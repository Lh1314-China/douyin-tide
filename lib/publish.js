// lib/publish.js
/**
 * 作品发布（L3）：图文 + 视频。
 *   · 校验：标题 ≤30 字（可空；超长报错，绝不静默截断）、图 2–35 张、视频 1 个
 *   · 三重闸门：dry 默认 true；真实写需 dry:false + confirm:true + allowWrites:true
 *     再过风控冷却（不联网）、单飞锁（调用方）、每日额度
 *   · 流程（CDP，流程/选择器整理自既往适配器记录，全部 unverified）：
 *       图文：fresh 标签页打开发布页 → 点「发布图文」→「点击上传」挂图（2–35 张）
 *             → 等标题框（30s）→ 填标题 → 富文本正文 → dry 到此为止 → 点「发布」
 *             → 等 /content/manage 或「发布成功」（30s）→ verified:false 保守判定
 *       视频：同页 input[type=file] 传 1 个视频 → 等标题框（120s）→ 同上 → 等 40s
 *   · /content/manage 与「发布成功」只代表提交/审核中，一律 verified:false
 * ============================================================================
 */
import {
  gotoPublishFresh,
  fillInput,
  insertRichText,
  clickText,
  attachFiles,
} from './cdp.js'

import { sleep } from './http.js'
import { lstat, realpath, open } from 'node:fs/promises'
import { resolve, relative, isAbsolute, sep } from 'node:path'

export const TITLE_MAX = 30
/** 正文上限：抖音页面实际上限未实测（unverified），先按保守值 1000 字校验，超限报错不静默截断 */
export const BODY_MAX = 1000
export const IMAGES_MIN = 2
export const IMAGES_MAX = 35
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const VIDEO_MAX_BYTES_DEFAULT = 500 * 1024 * 1024

const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.avi', '.webm', '.mkv', '.flv']

function imageMagicKind(buf) {
  if (!buf || buf.length < 2) return ''
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png'
  }
  const head6 = buf.length >= 6 ? buf.toString('ascii', 0, 6) : ''
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12)
    if (['avif', 'avis', 'heif', 'heic', 'mif1', 'msf1'].includes(brand)) return 'avif'
  }
  return ''
}

/**
 * 视频容器魔数校验（覆盖范围注明）：
 *   MP4/MOV/M4V 系：box 头 ftyp（偏移 4），仅认常见视频 brand（isom/iso2-6/mp41/mp42/mp71/avc1/qt/M4V/3gp/dash/f4v 等）；HEIC/AVIF 等图片 brand 拒收
 *   AVI：RIFF....AVI
 *   WebM/MKV（Matroska）：EBML 头 0x1A45DFA3
 *   FLV：'FLV'
 * 不在此列的容器（如 MPEG-PS/TS 裸流）会拒收——覆盖范围有限，宁拒勿放。
 */
function videoMagicKind(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12)
    const videoBrands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'mp71', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'qt  ', '3gp4', '3gp5', '3gp6', '3g2a', 'dash', 'f4v ', 'MSNV'])
    if (videoBrands.has(brand)) return 'mp4-family'
    return ''
  }
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'AVI '
  ) {
    return 'avi'
  }
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return 'matroska'
  }
  if (buf.toString('ascii', 0, 4) === 'FLV') return 'flv'
  return ''
}

function isWithin(root, target) {
  const win = process.platform === 'win32'
  const a = win ? root.toLowerCase() : root
  const b = win ? target.toLowerCase() : target
  const rel = relative(a, b)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

/** 公共文件校验：lstat 普通文件 + 拒符号链接 + realpath 白名单 + 大小/非空 + 头部读取 */
async function validateLocalFile(raw, n, roots, limit, kindLabel) {
  if (!raw || raw.includes('\0')) throw new Error(`第 ${n} 个${kindLabel}路径无效`)
  const abs = resolve(raw)
  let st
  try {
    st = await lstat(abs)
  } catch {
    throw new Error(`第 ${n} 个${kindLabel}不存在或无法访问`)
  }
  if (st.isSymbolicLink()) throw new Error(`第 ${n} 个${kindLabel}是符号链接，已拒绝`)
  if (!st.isFile()) throw new Error(`第 ${n} 个${kindLabel}不是普通文件，已拒绝`)
  let rp
  try {
    rp = await realpath(abs)
  } catch {
    throw new Error(`第 ${n} 个${kindLabel}无法解析真实路径`)
  }
  if (!roots.some((root) => isWithin(root, rp))) {
    throw new Error(`第 ${n} 个${kindLabel}不在允许的目录白名单内`)
  }
  if (st.size > limit) {
    throw new Error(`第 ${n} 个${kindLabel}超过大小上限（${Math.round(limit / 1024 / 1024)}MB）`)
  }
  if (st.size === 0) throw new Error(`第 ${n} 个${kindLabel}为空文件`)
  let head
  let fh = null
  try {
    fh = await open(rp, 'r')
    const buf = Buffer.alloc(32)
    const { bytesRead } = await fh.read(buf, 0, 32, 0)
    head = buf.subarray(0, bytesRead)
  } catch {
    throw new Error(`第 ${n} 个${kindLabel}读取失败`)
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
  return { rp, head, size: st.size }
}

async function collectRoots(dataDir, extraRoots) {
  const rawRoots = []
  if (dataDir) rawRoots.push(dataDir)
  if (Array.isArray(extraRoots)) rawRoots.push(...extraRoots)
  const roots = []
  for (const raw of rawRoots) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    try {
      const rp = await realpath(resolve(s))
      if (!roots.includes(rp)) roots.push(rp)
    } catch {
      /* 不存在的根目录忽略 */
    }
  }
  return roots
}

/**
 * 异步校验发布图片（在打开页面/上传前调用，工具与面板共用）：
 *   · lstat 必须是普通文件（拒绝符号链接/目录）
 *   · realpath 后必须位于 dataDir 或 settings.imageRoots 内
 *   · 魔数校验（JPEG/PNG/GIF/WEBP/BMP/AVIF 等）
 *   · 单张 ≤ IMAGE_MAX_BYTES（20MB）
 * 通过时返回 realpath 列表；错误不携带完整路径。
 */
export async function validateImageFiles(
  images = [],
  { dataDir = '', imageRoots = [], maxBytes = IMAGE_MAX_BYTES } = {},
) {
  const list = Array.isArray(images) ? images : [images]
  const roots = await collectRoots(dataDir, imageRoots)
  if (!roots.length) throw new Error('未配置允许的图片目录（dataDir / imageRoots），拒绝发布')
  const limit = Math.max(1, Number(maxBytes) || IMAGE_MAX_BYTES)
  const out = []
  for (let i = 0; i < list.length; i++) {
    const raw = String(list[i] ?? '').trim()
    const n = i + 1
    const { rp, head } = await validateLocalFile(raw, n, roots, limit, '图片')
    if (!imageMagicKind(head)) throw new Error(`第 ${n} 张图片不是受支持的图片文件（魔数校验失败）`)
    out.push(rp)
  }
  return out
}

/**
 * 异步校验发布视频（真实写前调用）：
 *   · 同图片的 lstat/realpath/白名单/大小校验，上限默认 500MB（可配置）
 *   · 魔数校验覆盖 MP4/MOV/M4V（ftyp）、AVI（RIFF）、WebM/MKV（EBML）、FLV；其它容器拒收
 */
export async function validateVideoFiles(
  videos = [],
  { dataDir = '', videoRoots = [], maxBytes = VIDEO_MAX_BYTES_DEFAULT } = {},
) {
  const list = Array.isArray(videos) ? videos : [videos]
  const roots = await collectRoots(dataDir, videoRoots)
  if (!roots.length) throw new Error('未配置允许的视频目录（dataDir / videoRoots），拒绝发布')
  const limit = Math.max(1, Number(maxBytes) || VIDEO_MAX_BYTES_DEFAULT)
  const out = []
  for (let i = 0; i < list.length; i++) {
    const raw = String(list[i] ?? '').trim()
    const n = i + 1
    const { rp, head } = await validateLocalFile(raw, n, roots, limit, '视频')
    if (!videoMagicKind(head)) {
      throw new Error(`第 ${n} 个视频不是受支持的视频容器（魔数校验失败；覆盖 MP4/MOV/AVI/WebM/MKV/FLV）`)
    }
    out.push(rp)
  }
  return out
}

export function isImageFile(f) {
  const ext = String(f).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ''
  return IMAGE_EXT.includes(ext)
}
export function isVideoFile(f) {
  const ext = String(f).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ''
  return VIDEO_EXT.includes(ext)
}

/** 发布内容纯文本校验（不碰文件系统）。超限抛错（含具体超了多少），绝不静默截断。 */
export function validateImagePost({ title = '', body = '', images = [] } = {}) {
  const t = String(title ?? '').trim()
  const b = String(body ?? '').trim()
  const imgs = (Array.isArray(images) ? images : [images]).map((f) => String(f ?? '').trim()).filter(Boolean)

  if (!t && !b) throw new Error('标题和正文不能都为空')
  if (t.length > TITLE_MAX) {
    throw new Error(`标题超长：${t.length} 字，上限 ${TITLE_MAX} 字（超 ${t.length - TITLE_MAX}）。已拒绝发布，不做静默截断`)
  }
  if (b.length > BODY_MAX) {
    throw new Error(`正文超长：${b.length} 字，保守上限 ${BODY_MAX} 字（超 ${b.length - BODY_MAX}）。已拒绝发布，不做静默截断（页面上限未实测，unverified）`)
  }
  if (imgs.length < IMAGES_MIN) throw new Error(`图文作品至少需要 ${IMAGES_MIN} 张图片`)
  if (imgs.length > IMAGES_MAX) {
    throw new Error(`图片过多：${imgs.length} 张，上限 ${IMAGES_MAX} 张`)
  }
  const badIdx = imgs.map((f, i) => (!isImageFile(f) ? i + 1 : 0)).filter(Boolean)
  if (badIdx.length) throw new Error('存在不是图片的文件（第 ' + badIdx.join('、') + ' 张）')
  const dupIdx = imgs.map((f, i) => (imgs.indexOf(f) !== i ? i + 1 : 0)).filter(Boolean)
  if (dupIdx.length) throw new Error('存在重复图片（第 ' + dupIdx.join('、') + ' 张）')
  return { title: t, body: b, images: imgs }
}

/** 视频作品纯文本校验（不碰文件系统）：标题 ≤30 可空，视频 1 个 */
export function validateVideoPost({ title = '', body = '', videos = [] } = {}) {
  const t = String(title ?? '').trim()
  const b = String(body ?? '').trim()
  const vids = (Array.isArray(videos) ? videos : [videos]).map((f) => String(f ?? '').trim()).filter(Boolean)

  if (!t && !b) throw new Error('标题和正文不能都为空')
  if (t.length > TITLE_MAX) {
    throw new Error(`标题超长：${t.length} 字，上限 ${TITLE_MAX} 字（超 ${t.length - TITLE_MAX}）。已拒绝发布，不做静默截断`)
  }
  if (b.length > BODY_MAX) {
    throw new Error(`正文超长：${b.length} 字，保守上限 ${BODY_MAX} 字（超 ${b.length - BODY_MAX}）。已拒绝发布，不做静默截断（页面上限未实测，unverified）`)
  }
  if (vids.length !== 1) throw new Error('视频作品需要且只能带 1 个视频文件')
  const badIdx = vids.map((f, i) => (!isVideoFile(f) ? i + 1 : 0)).filter(Boolean)
  if (badIdx.length) throw new Error('存在不是常见视频扩展名的文件（第 ' + badIdx.join('、') + ' 个）')
  return { title: t, body: b, videos: vids }
}

/** 今日已发布条数（从 posts.json 数今天的真实发布，图文+视频合计） */
export function countTodayPosts(posts = [], { now = new Date() } = {}) {
  const p = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  return (Array.isArray(posts) ? posts : []).filter(
    (r) => r && r.dry !== true && String(r.date ?? '').startsWith(today),
  ).length
}

/**
 * 写闸门（纯函数，可单测）。返回 { ok:true, dry } 或 { ok:false, why, message }。
 * 真实写要同时满足：dry===false、confirm===true、allowWrites===true、
 * 不在风控冷却中、每日额度未超。
 */
export function checkWriteGate({
  dry,
  confirm,
  allowWrites,
  settings = {},
  riskState = null,
  postsToday = 0,
  kind = 'post',
  dailyCap = 0,
  now = Date.now(),
} = {}) {
  const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
  if (wantDry) return { ok: true, dry: true }
  if (confirm !== true) {
    return { ok: false, why: 'confirm', message: '真实写需要 confirm:true（防误发；面板上对应「我确认」勾选）' }
  }
  if (allowWrites !== true) {
    return {
      ok: false,
      why: 'allowWrites',
      message: '写总闸未打开（settings.allowWrites=false）。请先在面板「设置 → 写闸门」明确打开，再执行真实写',
    }
  }
  // 冷却判断：调用方传入 riskState（读取 dataDir/risk-state.json 的结果）
  const untilMs = riskState ? Date.parse(String(riskState.until ?? '')) : NaN
  const cooling = Number.isFinite(untilMs) && untilMs > now
  if (cooling) {
    return {
      ok: false,
      why: 'risk',
      message: `风控冷却中（至 ${riskState?.until ?? '?'}），拒绝写操作且不联网`,
    }
  }
  const cap = Number(dailyCap ?? settings.postPerDay ?? 0) || 0
  if (cap > 0 && Number(postsToday) >= cap) {
    return {
      ok: false,
      why: 'quota',
      message: `已达今日额度：${kind} 每天上限 ${cap} 条，今天已 ${Number(postsToday)} 条`,
    }
  }
  return { ok: true, dry: false }
}

/** 发布页编辑器选择器（来自既往适配器记录，unverified） */
export const EDITOR_SELECTOR =
  '.zone-container.editor-kit-container [contenteditable="true"], .zone-container.editor-kit-container'
export const IMAGE_TITLE_SELECTOR = 'input[placeholder*="添加作品标题"]'
export const VIDEO_TITLE_SELECTOR = 'input[placeholder*="填写作品标题"]'

/** 共用发布尾部：填标题/正文 → dry 止步 → 点发布 → 等成功态（保守判定） */
async function finishPublish({ cdp, page, valid, dry, timeoutMs, waitExpr, successUrl, what }) {
  if (valid.title) await fillInput(cdp, page, what === 'video' ? VIDEO_TITLE_SELECTOR : IMAGE_TITLE_SELECTOR, valid.title)
  if (valid.body) await insertRichText(cdp, page, EDITOR_SELECTOR, valid.body)
  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      note: 'dry-run：标题/正文已填，未点发布（不提交、不真实发布）',
    }
  }
  await clickText(cdp, page, '发布', { maxWidth: 200 })
  const ok = await cdp.waitFor(page, waitExpr, timeoutMs, 1000)
  if (!ok) {
    throw new Error(
      `点了发布但页面没有进入内容管理/成功态（${timeoutMs / 1000} 秒内）。可能风控拦截、必填项缺失或页面改版；请人工核对发布页当前状态`,
    )
  }
  // 保守判定：/content/manage 或「发布成功」只是提交/审核中，不代表公开可见
  return {
    ok: true,
    dry: false,
    verified: false,
    stage: 'submitted-review',
    title: valid.title,
    url: successUrl,
    note: `${what === 'video' ? '视频' : '图文'}作品已提交，处于审核中。这是保守判定：公开可见与否需去内容管理页人工核对`,
  }
}

/**
 * 图文作品发布主流程（unverified：流程/选择器未实测）。
 * @param {object} o
 *   cdp          Cdp 实例
 *   post         { title, body, images }
 *   dry          干跑（默认 true）
 *   log          async (entry) => void  运行日志
 */
export async function publishImageWork({ cdp, post, dry = true, log = async () => {} } = {}) {
  const valid = validateImagePost(post)
  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      title: valid.title,
      bodyLength: valid.body.length,
      images: valid.images.length,
      note: '干跑完成：仅本地校验，未打开页面、未上传图片、未点发布、未真实发布',
    }
  }
  const page = await gotoPublishFresh(cdp)
  await sleep(5000)
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'page-open', dry, kind: 'image' })

  // 切到「发布图文」
  await clickText(cdp, page, '发布图文', { maxWidth: 160 }).catch((e) => {
    throw new Error('没找到「发布图文」入口（选择器未验证且页面可能改版）：' + String(e?.message ?? e))
  })
  await sleep(2500)

  // 挂图（2–35 张）：点「点击上传」文本触发 file chooser，attachFiles 三路降级
  await attachFiles(
    cdp,
    page,
    `(() => {
      const t = [...document.querySelectorAll('div,span,button')].find(e => (e.innerText||'').trim() === '点击上传' || (e.innerText||'').includes('点击上传'));
      if (t) t.click();
      return 'ok';
    })()`,
    valid.images,
  )

  // 等编辑器出现（30 秒上限）
  const editorUp = await cdp.waitFor(page, `!!document.querySelector('input[placeholder*="添加作品标题"]')`, 30000, 1000)
  if (!editorUp) throw new Error('图片上传后编辑器没出现（30 秒内）。可能未登录、页面改版或上传失败')
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'editor-up', dry, kind: 'image' })

  return finishPublish({
    cdp,
    page,
    valid,
    dry,
    timeoutMs: 30000,
    waitExpr: `location.href.includes('/content/manage') || (document.body.innerText||'').includes('发布成功')`,
    successUrl: 'https://creator.douyin.com/creator-micro/content/manage',
    what: 'image',
  })
}

/**
 * 视频作品发布主流程（unverified：流程/选择器未实测；封面后置未接入）。
 * @param {object} o
 *   cdp          Cdp 实例
 *   post         { title, body, videos }
 *   dry          干跑（默认 true）
 */
export async function publishVideoWork({ cdp, post, dry = true, log = async () => {} } = {}) {
  const valid = validateVideoPost(post)
  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      title: valid.title,
      bodyLength: valid.body.length,
      videos: valid.videos.length,
      note: '干跑完成：仅本地校验，未打开页面、未上传视频、未点发布、未真实发布',
    }
  }
  const page = await gotoPublishFresh(cdp)
  await sleep(6000)
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'page-open', dry, kind: 'video' })

  // input[type=file] 上传视频（1 个）
  await attachFiles(
    cdp,
    page,
    `(() => { const el = document.querySelector('input[type="file"]'); if (el) el.click(); return 'ok'; })()`,
    valid.videos.slice(0, 1),
  )

  // 等编辑器出现（上传可能很慢，120 秒上限）
  const editorUp = await cdp.waitFor(page, `!!document.querySelector('input[placeholder*="填写作品标题"]')`, 120000, 1500)
  if (!editorUp) throw new Error('抖音视频上传后编辑器没出现（120 秒内）。可能未登录、视频还在转码或页面改版')
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'editor-up', dry, kind: 'video' })

  return finishPublish({
    cdp,
    page,
    valid,
    dry,
    timeoutMs: 40000,
    waitExpr: `location.href.includes('/content/manage') || (document.body.innerText||'').includes('发布成功')`,
    successUrl: 'https://creator.douyin.com/creator-micro/content/manage',
    what: 'video',
  })
}
