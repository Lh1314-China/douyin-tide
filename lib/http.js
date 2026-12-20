// lib/http.js
/**
 * HTTP 底座：限速（滑动窗口）、超时、错误脱敏。
 * 只给读接口与签名服务用；发布走 CDP，不经过这里。
 * ============================================================================
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { detectRisk } from './risk.js'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const p = m.slice(1).map((x) => Number(x))
  if (p.some((n) => n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

/**
 * 把 IPv6 字面量展开成 8 组 16-bit 数字；失败返回 null。
 * 处理 :: 压缩、::ffff:1.2.3.4 点分式、以及校验非法分组。
 */
function expandIPv6(raw) {
  let s = String(raw ?? '').toLowerCase().trim()
  if (!s || s.includes('%')) return null // 带 zone-id（fe80::1%eth0）一律按不可解析处理
  // 点分 IPv4 尾段 → 两个 hextet
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':')
    if (idx < 0) return null
    const tail = s.slice(idx + 1)
    const parts = tail.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = (parts[0] << 8) | parts[1]
    const lo = (parts[2] << 8) | parts[3]
    s = s.slice(0, idx + 1) + hi.toString(16) + ':' + lo.toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null // 多个 ::
  let head
  let tail
  if (halves.length === 2) {
    head = halves[0] ? halves[0].split(':') : []
    tail = halves[1] ? halves[1].split(':') : []
  } else {
    head = s.split(':')
    tail = []
  }
  const fill = 8 - head.length - tail.length
  if (fill < 0) return null
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8) return null
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  if (nums.some((n) => !Number.isFinite(n))) return null
  return nums
}

/** IPv4 映射段（两组 16-bit）→ 点分十进制 */
function v4Of(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

/**
 * 完整 IPv6 判私/回环/链路本地（先展开成 8 组再判，防压缩写法绕过）：
 *   ::/128、::1、::/96（IPv4-compatible，整体拒绝，保守）、::ffff:0:0/96（按内嵌 IPv4 判）、
 *   64:ff9b::/96（整体拒绝，保守）、2002::/16（6to4，按内嵌 IPv4 判）、2001::/32（Teredo，整体拒绝，保守）、
 *   fc00::/7、fe80::/10、ff00::/8。
 * 解析失败（含 zone-id / 非法写法）一律按「不可出站」处理（保守，fail-closed）。
 */
function isPrivateIPv6(raw) {
  const nums = expandIPv6(String(raw ?? ''))
  if (!nums) return true
  if (nums.every((n) => n === 0)) return true // ::/128
  if (nums.slice(0, 7).every((n) => n === 0) && nums[7] === 1) return true // ::1
  // ::/96（IPv4-compatible，如 ::7f00:1 / ::127.0.0.1）：整体拒绝（保守；已早判 :: 与 ::1）
  if (nums.slice(0, 6).every((n) => n === 0)) return true
  // ::ffff:0:0/96 → IPv4 映射
  if (nums.slice(0, 5).every((n) => n === 0) && nums[5] === 0xffff) {
    return isPrivateIPv4(v4Of(nums[6], nums[7]))
  }
  const first = nums[0]
  const second = nums[1]
  // 64:ff9b::/96（NAT64）：整体拒绝（保守；内嵌 IPv4 可能指向内网且目标由网关解析）
  if (first === 0x0064 && second === 0xff9b && nums.slice(2, 6).every((n) => n === 0)) return true
  // 2002::/16（6to4）：按内嵌 IPv4 判
  if (first === 0x2002) return isPrivateIPv4(v4Of(nums[1], nums[2]))
  // 2001::/32（Teredo，内嵌地址经混淆）：整体拒绝（保守）
  if (first === 0x2001 && second === 0) return true
  if ((first & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true // fe80::/10
  if ((first & 0xff00) === 0xff00) return true // ff00::/8
  return false
}

/**
 * 出站 URL 安全校验（防 SSRF / 密钥外送）：
 * 只允许 https，拒绝带凭据、本机/内网主机名、回环/私网/链路本地字面 IP。
 * 返回规范化后的 href；校验失败抛出明确错误。
 */
export function validateOutboundUrl(raw, { label = '接口地址' } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(`${label}为空`)
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error(`${label}不是合法 URL`)
  }
  if (u.protocol !== 'https:') throw new Error(`${label}只允许 https://（当前 ${u.protocol}）`)
  if (u.username || u.password) throw new Error(`${label}不能包含用户名或密码`)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) throw new Error(`${label}缺少主机名`)
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`${label}不允许指向本机或内网主机（${host}）`)
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare.includes(':')) {
    if (isPrivateIPv6(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv6 地址`)
  } else if (/^\d+(?:\.\d+){3}$/.test(bare)) {
    if (isPrivateIPv4(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv4 地址`)
  }
  return u.href
}

/** 地址字面值是否属于本机/内网/链路本地等不可出站范围（IPv4 与 IPv6） */
export function isPrivateAddress(addr) {
  const bare = String(addr ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!bare) return true
  if (bare.includes(':')) return isPrivateIPv6(bare)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) return isPrivateIPv4(bare)
  return false
}

function isIpLiteralHost(host) {
  const bare = String(host ?? '').replace(/^\[|\]$/g, '')
  return bare.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)
}

/**
 * DNS 解析层出站校验：在 validateOutboundUrl 的字面检查之后，
 * 把所有解析出的 A/AAAA 地址逐一检查，任一命中本机/内网/链路本地/组播等即拒绝。
 * 注意：校验与实际 fetch 的 DNS 解析之间仍有极小的重绑定窗口（fetch 内部会再解析一次），
 * 需要出站防火墙/代理兜底；此处为纵深防御的一层。
 */
export async function assertOutboundUrlAllowed(raw, { label = '接口地址', dnsLookupImpl = null } = {}) {
  const href = validateOutboundUrl(raw, { label })
  const u = new URL(href)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (isIpLiteralHost(host)) return href
  const lookupFn = typeof dnsLookupImpl === 'function' ? dnsLookupImpl : dnsLookup
  let addrs
  try {
    addrs = await lookupFn(host, { all: true, verbatim: true })
  } catch (e) {
    const code = e && (e.code || e.message) ? String(e.code || e.message).slice(0, 60) : 'lookup-failed'
    throw new Error(`${label}域名解析失败（${host}，${code}）`)
  }
  const list = Array.isArray(addrs) ? addrs : addrs ? [addrs] : []
  if (!list.length) throw new Error(`${label}域名没有解析结果（${host}）`)
  for (const a of list) {
    const ip = String(a && typeof a === 'object' ? a.address ?? '' : a ?? '').trim().replace(/^\[|\]$/g, '')
    if (!ip) continue
    if (isPrivateAddress(ip)) {
      throw new Error(`${label}域名解析到本机/内网地址（${host} → ${ip}），已拒绝`)
    }
  }
  return href
}

/** 有上限地读取响应文本，避免无界 res.text() 吃光内存 */
export async function readTextLimited(res, maxBytes = MAX_RESPONSE_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || MAX_RESPONSE_BYTES)
  const lenHeader =
    res?.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN
  if (Number.isFinite(lenHeader) && lenHeader > limit) {
    throw new Error(`响应体超过上限（${limit} 字节）`)
  }
  const body = res?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))
        total += buf.byteLength
        if (total > limit) {
          try {
            await reader.cancel()
          } catch {
            /* ignore */
          }
          throw new Error(`响应体超过上限（${limit} 字节）`)
        }
        chunks.push(buf)
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        /* ignore */
      }
    }
    const out = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return new TextDecoder().decode(out)
  }
  const text = String((await res.text()) ?? '')
  if (Buffer.byteLength(text, 'utf8') > limit) throw new Error(`响应体超过上限（${limit} 字节）`)
  return text
}

/** 从错误文本里抹掉常见敏感串（key/cookie/token） */
export function scrubError(text) {
  let s = String(text ?? '')
  s = s.replace(/(sk-[A-Za-z0-9_-]{4,})/g, 'sk-***')
  s = s.replace(/(api[_-]?key=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(sessionid=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(msToken=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
  s = s.replace(/(ttwid=)[^&\s"']+/gi, '$1***')
  return s
}

/**
 * 滑动窗口限速器。
 * const lim = rateLimiter({ perMinute: 20 })
 * await lim.take()   // 超速时等待
 */

export function rateLimiter({ perMinute = 20 } = {}) {
  const max = Math.max(1, Math.min(600, Math.floor(Number(perMinute) || 20)))
  const hits = []
  return {
    max,
    async take() {
      const now = Date.now()
      while (hits.length && now - hits[0] >= 60_000) hits.shift()
      if (hits.length >= max) {
        const waitMs = 60_000 - (now - hits[0]) + 50
        await sleep(Math.max(50, waitMs))
        return this.take()
      }
      hits.push(Date.now())
      return hits.length
    },
  }
}

/**
 * 带超时与限速的 GET JSON。
 * 返回 { status, json, text }；HTTP 非 2xx 不抛错（调用方决定怎么处理），
 * 网络异常抛错但已脱敏；命中风控信号时抛带 risk 标记的错误。
 */
export async function getJson(url, { rate = null, timeoutMs = 15000, headers = {}, fetchImpl = null, dnsLookupImpl = null } = {}) {
  const f = fetchImpl || fetch
  const safeUrl = await assertOutboundUrlAllowed(url, { label: '请求地址', dnsLookupImpl })
  if (rate && typeof rate.take === 'function') await rate.take()
  let res
  try {
    res = await f(safeUrl, {
      method: 'GET',
      headers: { ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      // 只留 host/path，不带 query（query 可能带 key/msToken 等敏感参数）
      let where = ''
      try {
        const u = new URL(safeUrl)
        where = `${u.host}${u.pathname}`
      } catch {
        where = ''
      }
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）${where ? '：' + where : ''}`)
    }
    throw new Error('网络请求失败：' + scrubError(e?.message ?? e))
  }
  let text = ''
  try {
    text = await readTextLimited(res, MAX_RESPONSE_BYTES)
  } catch (e) {
    throw new Error('响应读取失败：' + scrubError(e?.message ?? e))
  }
  const risk = detectRisk({ status: res.status, body: text })
  if (risk) {
    const err = new Error(`风控信号 ${risk}（HTTP ${res.status}）`)
    err.risk = risk
    err.status = res.status
    throw err
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 4000) }
}

/** POST JSON（给签名服务用）；语义同 getJson */
export async function postJson(url, body, { timeoutMs = 15000, headers = {}, fetchImpl = null, dnsLookupImpl = null } = {}) {
  const f = fetchImpl || fetch
  const safeUrl = await assertOutboundUrlAllowed(url, { label: '请求地址', dnsLookupImpl })
  let res
  try {
    res = await f(safeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)
    }
    throw new Error('网络请求失败：' + scrubError(e?.message ?? e))
  }
  let text = ''
  try {
    text = await readTextLimited(res, MAX_RESPONSE_BYTES)
  } catch (e) {
    throw new Error('响应读取失败：' + scrubError(e?.message ?? e))
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}：${scrubError(text.slice(0, 200))}`)
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('返回不是合法 JSON：' + scrubError(text.slice(0, 200)))
  }
  return json
}

/**
 * 同源校验（route 纵深防御）：
 *   · 有 Origin/Referer 头时，其主机必须与请求 Host 一致（Origin:'null' 视为不同源）
 *   · 两个头都缺省时放行（DSH webServer 内部调用可能不带；若宿主已有鉴权，本层不冲突）
 * 返回 null（通过）或错误描述字符串。
 */
/** 主机名归一（去 IPv6 方括号、去尾点、小写） */
function normHostname(h) {
  return String(h ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/** 解析 Host 头的主机名（支持 IPv4/域名/[IPv6]:port；非法返回空串） */
function hostHeaderHostname(rawHost) {
  const raw = String(rawHost ?? '').trim()
  if (!raw) return ''
  try {
    const u = new URL('http://' + raw)
    if (u.username || u.password || (u.pathname && u.pathname !== '/')) return ''
    return normHostname(u.hostname)
  } catch {
    return ''
  }
}

export function sameOriginGuard(req) {
  const headers = req?.headers ?? {}
  const host = hostHeaderHostname(headers.host)
  if (!host) return '同源校验失败：请求缺 Host 头或 Host 非法'
  for (const key of ['origin', 'referer']) {
    const raw = headers[key]
    if (raw === undefined || raw === null || String(raw) === '') continue
    let u
    try {
      u = new URL(String(raw))
    } catch {
      return `同源校验失败：${key} 不是合法 URL`
    }
    const h = normHostname(u.hostname)
    if (h !== host) return `同源校验失败：${key} 主机 ${h} ≠ ${host}`
  }
  return null
}

/** 写请求 body 的 content-type 判定：缺失/非 application/json 都返回错误（调用方回 415） */
export function checkBodyContentType(req) {
  const ct = String(req?.headers?.['content-type'] ?? '').trim().toLowerCase()
  // 精确匹配媒体类型（忽略 charset 等参数）；避免 application/jsonp/text 夹带 application/json 被放行
  const media = ct.split(';')[0].trim()
  if (media !== 'application/json') return 'content-type 必须是 application/json'
  return null
}

/** 读取请求体（带字节上限），返回 utf8 文本；超上限抛错（调用方回 413） */
export async function readBodyBuffer(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const c of req) {
    const buf = typeof c === 'string' ? Buffer.from(c, 'utf8') : c
    total += buf.length
    if (total > maxBytes) throw new Error(`请求体超过上限（${maxBytes} 字节）`)
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}
