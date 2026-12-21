// lib/cdp.js
/**
 * CDP 底座：专用 Edge/Chromium 通道 + 页面操作原语。
 *   · 专用调试端口（默认 9344）+ 专用 profile（<dataDir>/edge-profile/）
 *   · 端口被其它浏览器占用时明确报错，不静默换端口
 *   · 发布页必须 fresh 标签页：同域旧页 SPA 会僵（既往适配器记录），发布前先关同域旧页
 *   · 错误一律抛出，不吞；不碰密码/验证码/人脸
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { sleep } from './http.js'

export const PUBLISH_URL = 'https://creator.douyin.com/creator-micro/content/upload'
export const CREATOR_HOME = 'https://creator.douyin.com'
export const MAIN_HOME = 'https://www.douyin.com'

export class CdpError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'CdpError'
    this.detail = detail
  }
}

export class Cdp {
  constructor({ port = 9344, timeout = 15000, fetchImpl = null, shotsDir = '' } = {}) {
    this.port = port
    this.timeout = timeout
    this.fetch = fetchImpl || fetch
    this.shotsDir = shotsDir ? resolve(String(shotsDir)) : ''
    this.ws = null
    this.page = null
    this._id = 0
    this._pending = new Map()
  }

  get base() {
    return `http://127.0.0.1:${this.port}`
  }

  async _http(path, init) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.timeout)
    try {
      const res = await this.fetch(this.base + path, { ...init, signal: ctrl.signal })
      if (!res.ok) throw new CdpError(`HTTP ${res.status} ${path}`)
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async version() {
    try {
      return await this._http('/json/version')
    } catch (e) {
      throw new CdpError(`CDP 通道不可达（端口 ${this.port}）：` + (e?.message ?? e))
    }
  }

  async pages() {
    return this._http('/json/list')
  }

  async findPage(match) {
    const list = await this.pages()
    const key = String(match || '')
    return (
      (list || []).find(
        (p) => p.type === 'page' && (String(p.url || '').includes(key) || String(p.title || '').includes(key)),
      ) || null
    )
  }

  async openPage(url) {
    // Chromium 新版 /json/new 需要 PUT；实测 Edge 会忽略 query 里的 url、只给 about:blank，
    // 所以开页后再显式 Page.navigate（否则页内 fetch 跨源会 Failed to fetch）
    const res = await this.fetch(`${this.base}/json/new`, { method: 'PUT' })
    if (!res.ok) throw new CdpError('开新页失败：HTTP ' + res.status)
    const page = await res.json()
    if (url) await this.navigate(page, url)
    return page
  }

  async closePage(pageId) {
    try {
      await this.fetch(`${this.base}/json/close/${pageId}`)
      return true
    } catch {
      return false
    }
  }

  async navigate(page, url) {
    await this.connect(page)
    await this.send('Page.enable')
    await this.send('Page.navigate', { url })
    await sleep(1500)
    return await this.eval(page, 'location.href')
  }

  async connect(page) {
    if (this.ws && this.page && this.page.id === page.id) return this.ws
    await this.close()
    this.page = page
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError('CDP 连接超时')), this.timeout)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new CdpError('CDP 连接失败'))
      }
    })
    this.ws = ws
    ws.onmessage = (ev) => {
      let m
      try {
        m = JSON.parse(ev.data)
      } catch {
        return
      }
      if (m.id && this._pending.has(m.id)) {
        const p = this._pending.get(m.id)
        this._pending.delete(m.id)
        if (m.error) p.reject(new CdpError(m.error.message || 'CDP error', m.error))
        else p.resolve(m.result)
      }
    }
    return ws
  }

  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new CdpError('还没连接页面'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new CdpError('CDP 超时：' + method))
      }, this.timeout)
      this._pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(page, expression) {
    await this.connect(page)
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r && r.exceptionDetails) throw new CdpError('页面脚本抛错', r.exceptionDetails)
    return r?.result?.value
  }

  async shot(page, outPath) {
    const root = this.shotsDir
    if (!root) throw new CdpError('截图目录未配置，拒绝写入')
    const target = resolve(root, String(outPath ?? ''))
    const rel = relative(root, target)
    if (rel === '' || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
      throw new CdpError('截图路径越界：只允许写入 dataDir/shots 目录内')
    }
    await this.connect(page)
    await this.send('Page.enable')
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    mkdirSync(root, { recursive: true })
    writeFileSync(target, Buffer.from(r.data, 'base64'))
    return target
  }

  async setFiles(page, selector, files) {
    await this.connect(page)
    await this.send('DOM.enable')
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const q = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    if (!q || !q.nodeId) throw new CdpError('找不到文件输入框：' + selector)
    await this.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files })
    return true
  }

  async waitFor(page, expression, timeoutMs = 15000, intervalMs = 500) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const ok = await this.eval(page, expression)
      if (ok) return true
      await sleep(intervalMs)
    }
    return false
  }

  async close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        /* ignore */
      }
      this.ws = null
      this.page = null
    }
  }
}

// ── 通道管理 ─────────────────────────────────────────────

/** 探测通道是否已就绪（不拉起浏览器） */
export async function channelVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 找 Edge/Chromium 可执行文件（跨平台候选；可用 DOUYIN_TIDE_BROWSER 覆盖） */
export function findBrowserExecutable() {
  const override = String(process.env.DOUYIN_TIDE_BROWSER ?? '').trim()
  if (override) return override
  const win = process.platform === 'win32'
  const localAppData = process.env.LOCALAPPDATA || ''
  const candidates = win
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        localAppData ? join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome', '/usr/bin/chromium']
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return ''
}

/**
 * 确保专用通道已启动：端口通就直接用；不通就拉起专用 Edge（独立 profile + 调试端口）。
 * 端口被非目标浏览器占用（version 返回但没有 Browser 头）时明确报错。
 * @returns {{launched:boolean, port:number, version:object}}
 */
export async function ensureChannel({ port = 9344, profileDir = '', timeoutMs = 20000 } = {}) {
  let v = await channelVersion(port)
  if (v) {
    if (!String(v.Browser ?? '')) {
      throw new CdpError(`端口 ${port} 已被其它进程占用且不是浏览器调试通道，请换 cdpPort`)
    }
    return { launched: false, port, version: v }
  }
  const exe = findBrowserExecutable()
  if (!exe) throw new CdpError('找不到 Edge/Chromium 可执行文件（可用环境变量 DOUYIN_TIDE_BROWSER 指定）')
  const args = [
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2',
  ]
  if (profileDir) args.push('--user-data-dir=' + profileDir)
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {}) // 拉起失败由下面的探测如实报
  child.unref()
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    v = await channelVersion(port)
    if (v) return { launched: true, port, version: v }
    await sleep(500)
  }
  throw new CdpError(`浏览器调试通道起不来（端口 ${port} 不可达，进程已拉起但未就绪）`)
}

// ── 页面原语 ─────────────────────────────────────────────

/** 原生 setter 写 input（React 受控组件要靠原生 setter + input 事件） */
export async function fillInput(cdp, page, selector, value) {
  const out = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    try { d.set.call(el, ${JSON.stringify(String(value))}); } catch { el.value = ${JSON.stringify(String(value))}; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok:' + (el.value || '').slice(0, 16);
  })()`)
  if (String(out).startsWith('no-el')) throw new Error('找不到输入框：' + selector)
  return out
}

/** contenteditable / 富文本：全选旧内容再注入（替换而非追加） */
export async function insertRichText(cdp, page, selector, text) {
  const focused = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    el.focus();
    const sel = getSelection(); const r = document.createRange();
    r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
    return document.activeElement === el || el.contains(document.activeElement) ? 'ok' : 'focus-miss';
  })()`)
  if (focused !== 'ok') throw new Error('编辑器聚焦失败：' + selector + ' → ' + focused)
  await cdp.connect(page)
  await cdp.send('Input.insertText', { text: String(text) })
  await sleep(600)
  const len = await cdp.eval(
    page,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.innerText || '').length : -1 })()`,
  )
  const need = Math.min(20, String(text).length)
  if (!(len >= need)) throw new Error('正文没写进去（长度 ' + len + ' < ' + need + '）')
  return len
}

/** 自定义元素/普通按钮：按文本点（宽度上限防误点容器） */
export async function clickText(cdp, page, text, { maxWidth = 400 } = {}) {
  const out = await cdp.eval(page, `(() => {
    const T = ${JSON.stringify(text)};
    const els = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter(e => {
      const t = (e.innerText || '').trim();
      const r = e.getBoundingClientRect();
      return t === T && r.width > 8 && r.height > 8 && r.width < ${maxWidth};
    });
    const el = els[els.length - 1] || els[0];
    if (!el) return 'none';
    (el.tagName === 'BUTTON' ? el : (el.closest('button') || el)).click();
    return 'clicked';
  })()`)
  if (out !== 'clicked') throw new Error('找不到按钮：' + text)
  await sleep(500)
}

/**
 * 真鼠标点：自定义元素对 .click() 无反应时，按 rect 走 Input.dispatchMouseEvent。
 */
export async function realClick(cdp, page, selector) {
  const rect = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'none';
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return 'invisible';
    return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
  })()`)
  if (rect === 'none' || rect === 'invisible') throw new Error('点不到元素：' + selector + ' → ' + rect)
  const [x, y] = JSON.parse(rect)
  await cdp.connect(page)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
  await sleep(120)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(90)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  await sleep(400)
}

/**
 * 挂附件：三条路自动降级
 *   0) 页面里已有 input[type=file]（按 selector 选，默认全部）→ DOM.setFileInputFiles 直接灌路径
 *   1) 触发上传入口 + Page.fileChooserOpened 拦截 → 按 backendNodeId 灌
 *   2) 兜底：再试一次 DOM input（系统对话框 UIA 路径不跨平台，不实现，失败如实报）
 * 2026-12-20 真机只读校准：抖音「发布图文」tab 下页面同时存在两个 input[type=file]
 * （第一个是视频 accept、第二个才是图片 accept 且 multiple），所以必须用 selector 精确选，
 * 否则会把图片灌进视频输入框。
 */
export async function attachFiles(cdp, page, triggerExpr, files, { selector = 'input[type="file"]' } = {}) {
  await cdp.connect(page)
  await cdp.send('Page.enable')
  await cdp.send('DOM.enable')
  const selJson = JSON.stringify(String(selector || 'input[type="file"]'))

  const setDomInput = async () => {
    const accepts = JSON.parse(
      (await cdp.eval(page, `/*dyt:accepts*/JSON.stringify([...document.querySelectorAll(${selJson})].map(e => e.accept || ''))`)) ||
        '[]',
    )
    if (!accepts.length) return false
    const doc = await cdp.send('DOM.getDocument', { depth: -1 })
    const nodes = await cdp.send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: String(selector || 'input[type="file"]') })
    const nodeId = (nodes.nodeIds || [])[0]
    if (!nodeId) return false
    await cdp.send('DOM.setFileInputFiles', { nodeId, files })
    await sleep(1500)
    return true
  }

  if (await setDomInput()) return files.length

  let chooser = null
  const prevOnMessage = cdp.ws.onmessage
  cdp.ws.onmessage = (ev2) => {
    try {
      const m = JSON.parse(ev2.data)
      if (m.method === 'Page.fileChooserOpened') chooser = m.params
    } catch {
      /* ignore */
    }
    prevOnMessage(ev2)
  }
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true })
  try {
    await cdp.eval(page, triggerExpr)
    const started = Date.now()
    while (!chooser && Date.now() - started < 5000) {
      if (await cdp.eval(page, `/*dyt:filecount*/document.querySelectorAll(${selJson}).length > 0`)) break
      await sleep(300)
    }
    if (chooser?.backendNodeId) {
      await cdp.send('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files })
      await sleep(1500)
      return files.length
    }
  } finally {
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    cdp.ws.onmessage = prevOnMessage
  }
  if (await setDomInput()) return files.length

  throw new Error('挂附件失败：DOM 无 file input（selector=' + String(selector) + '）、文件选择框拦截也没触发')
}

/**
 * 打开发布页：必须 fresh 标签页——关掉同域旧页再开新页。
 * （既往适配器记录：长期复用的标签页 setFiles 后上传不触发，SPA 会僵。）
 */
export async function gotoPublishFresh(cdp, url = PUBLISH_URL) {
  const host = new URL(url).host
  const pages = await cdp.pages()
  for (const p of (pages || []).filter((x) => x.type === 'page' && String(x.url || '').includes(host))) {
    await cdp.closePage(p.id)
  }
  await sleep(900)
  const page = await cdp.openPage(url)
  // openPage 内部已 Page.navigate + 等 1.5s；这里不再重复导航，避免 SPA 被二次加载重刷
  return page
}
