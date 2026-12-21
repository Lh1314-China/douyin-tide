// lib/publish.js
/**
 * 作品发布（L3）：图文 + 视频。
 *   · 校验：标题 ≤30 字（可空；超长报错，绝不静默截断）、图 1–35 张（2026-12-20 只读 DOM 校准：
 *     发布页写「最多支持上传35张图片，图片格式不支持gif格式」，内容管理页有 1 张图的图文实例；
 *     任务书里「1–9 张」与页面实测不符，按页面实测 1–35）、视频 1 个
 *   · 三重闸门：dry 默认 true；真实写需 dry:false + confirm:true + allowWrites:true
 *     再过风控冷却（不联网）、单飞锁（调用方）、每日额度
 *   · 流程（CDP；2026-12-20 真机只读 DOM 校准上传入口/输入框/成功判据，编辑器与发布键仍未实测）：
 *       图文：fresh 标签页打开发布页 → 等发布页壳（tab-item）→ 点「发布图文」tab
 *             → 等图片 input[type=file][accept*="image"]（multiple=true；页面上先有一个视频 input，必须按
 *               accept 选，不能取第一个 input）→ 挂图（1–35 张）→ 等编辑器（30s）
 *             → 填标题/正文（失败带 code+诊断）→ 找非 disabled 的「发布」→ 点发布
 *             → 等 /content/manage 或「发布成功」（30s）→ 只读跳内容管理页核对「作品 (N)」计数/标题
 *       视频：同页 input[type=file][accept*="video"] 传 1 个视频 → 等编辑器（120s）→ 同上 → 等 40s
 *   · 状态：2026-12-20 只读 DOM 证据不足以证明真实提交成功，PUBLISH_STATUS 保持 'unverified'；
 *     提交成功判据只代表提交/审核中，一律 verified:false，不假成功。
 *   · 错误：PublishError 带 code + detail（诊断快照：url/tabs/fileInputs/inputs/publishBtn/flags/bodyText 摘要）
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
/** 2026-12-20 只读 DOM：发布页「最多支持上传35张图片」；内容管理页存在 1 张图的图文作品 → 下限 1 */
export const IMAGES_MIN = 1
export const IMAGES_MAX = 35
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const VIDEO_MAX_BYTES_DEFAULT = 500 * 1024 * 1024

export const MANAGE_URL = 'https://creator.douyin.com/creator-micro/content/manage'

/** 台账状态：只读 DOM 只校准了上传入口/输入框/管理页；真实上传与提交未实测 → 保持 unverified */
export const PUBLISH_STATUS = 'unverified'
export const PUBLISH_IMAGE_CALIBRATED = false
export const PUBLISH_VIDEO_CALIBRATED = false

/** 选择器清单（2026-12-20 真机只读 DOM 校准；编辑器/发布键来自既往适配器记录，未实测） */
export const PUBLISH_SELECTORS = Object.freeze({
  uploadUrl: 'https://creator.douyin.com/creator-micro/content/upload',
  manageUrl: MANAGE_URL,
  imageTabText: '发布图文',
  videoTabText: '发布视频',
  // 真机只读：两个 file input 同时存在；第一个 accept 是视频，图片必须是第二个（accept 含 image）
  imageFileInput: 'input[type="file"][accept*="image"]',
  videoFileInput: 'input[type="file"][accept*="video"]',
  imageAccept:
    'image/png,image/jpeg,image/jpg,image/bmp,image/webp,image/tif',
  videoAccept:
    'video/x-flv,video/mp4,video/x-m4v,video/*,.flv,.avi,.wmv,.webm,.ts,.mp4,.mpeg4,.mov,.m4v,.mpg,.mkv,.m4',
  titleImage: [
    'input[placeholder*="添加作品标题"]',
    'input[placeholder*="作品标题"]',
    'textarea[placeholder*="添加作品标题"]',
    'textarea[placeholder*="作品标题"]',
  ],
  titleVideo: [
    'input[placeholder*="填写作品标题"]',
    'input[placeholder*="作品标题"]',
    'textarea[placeholder*="填写作品标题"]',
    'textarea[placeholder*="作品标题"]',
  ],
  editor: [
    '.zone-container.editor-kit-container [contenteditable="true"]',
    '.zone-container.editor-kit-container',
    '[contenteditable="true"]',
  ],
  publishText: ['发布', '立即发布', '发布作品'],
  manageCountPattern: '作品 (N)',
})

const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.avif']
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
 * 注：2026-12-20 只读 DOM 见页面写「图片格式不支持gif格式」，gif 在 validateImagePost 层按扩展名拒收
 * （本层魔数保持既有覆盖范围，不破坏存量校验契约）。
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
  const gifIdx = imgs.map((f, i) => (/\.gif$/i.test(f) ? i + 1 : 0)).filter(Boolean)
  if (gifIdx.length) {
    throw new Error(
      '存在 GIF 图片（第 ' +
        gifIdx.join('、') +
        ' 张）：抖音图文发布页注明「图片格式不支持gif格式」（2026-12-20 只读 DOM 校准），请改用 JPG/PNG/WEBP/BMP',
    )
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

/** 发布页编辑器选择器（来自既往适配器记录，unverified；2026-12-20 只读 DOM 无法在校验前拿到） */
export const EDITOR_SELECTOR =
  '.zone-container.editor-kit-container [contenteditable="true"], .zone-container.editor-kit-container'
export const IMAGE_TITLE_SELECTOR = 'input[placeholder*="添加作品标题"]'
export const VIDEO_TITLE_SELECTOR = 'input[placeholder*="填写作品标题"]'

// ── 错误与诊断（2026-12-20 按 XHS 模板补 code + 只读诊断） ──────────────

export class PublishError extends Error {
  constructor(message, code = 'ERR_PUBLISH', detail = null) {
    super(message)
    this.name = 'PublishError'
    this.code = code
    if (detail !== null) this.detail = detail
  }
}

/** 只读页面诊断（不点任何东西、不填任何内容）：给失败带现场快照 */
const DIAG_EXPR = String.raw`/*dyt:diag*/(() => {
  const txt = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const bodyText = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim();
  const tabs = [...document.querySelectorAll('[class*="tab-item"], .creator-tab')].map(e => txt(e)).filter(t => t && t.length <= 20).slice(0, 12);
  const fileInputs = [...document.querySelectorAll('input[type=file]')].map((e, i) => ({
    index: i, accept: String(e.getAttribute('accept') || ''), multiple: e.hasAttribute('multiple'), disabled: !!e.disabled, cls: String(e.className || '').slice(0, 80),
  }));
  const inputs = [...document.querySelectorAll('input:not([type=file]), textarea')].map(e => ({
    tag: e.tagName, type: e.type || '', placeholder: String(e.placeholder || ''), maxLength: e.maxLength, cls: String(e.className || '').slice(0, 120), visible: vis(e), rect: rectOf(e),
  })).filter(x => x.placeholder || x.type === 'text' || x.tag === 'TEXTAREA').slice(0, 20);
  const editables = [...document.querySelectorAll('[contenteditable="true"], [contenteditable=""]')].map(e => ({
    tag: e.tagName, cls: String(e.className || '').slice(0, 120), placeholder: String(e.getAttribute('data-placeholder') || e.getAttribute('placeholder') || ''), visible: vis(e), rect: rectOf(e),
  })).slice(0, 10);
  const buttonEls = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter(e => {
    const t = txt(e); if (!t || t.length > 12) return false;
    return /^(发布|立即发布|发布作品|上传视频|上传图文)$/.test(t) && vis(e);
  }).map(e => ({
    tag: e.tagName, text: txt(e),
    disabled: e.disabled === true || e.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(e.className || '')),
    cls: String(e.className || '').slice(0, 120), rect: rectOf(e), width: Math.round(e.getBoundingClientRect().width),
  })).slice(0, 20);
  const publishBtn = buttonEls.find(b => b.text === '发布') || null;
  const flags = {
    login: /扫码登录|登录后|请先登录|验证码登录|手机号登录|登录已过期|重新登录/.test(bodyText),
    risk: /安全验证|滑动验证|拖动滑块|请完成验证|操作频繁|操作过于频繁|账号异常|访问异常|发布频繁|内容违规|涉嫌违规/.test(bodyText),
    uploadFailed: /上传失败|上传出错|图片格式不支持|不支持该格式|文件过大|视频上传失败/.test(bodyText),
    publishFailed: /发布失败|提交失败|标题不能为空|正文不能为空|请填写标题|请填写正文|内容不能为空/.test(bodyText),
    success: /发布成功|作品已发布|发布完成|提交成功/.test(bodyText),
    review: /审核中|正在审核/.test(bodyText),
  };
  const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
  return JSON.stringify({
    href: String(location.href), host: String(location.host), title: String(document.title || ''), ready: String(document.readyState || ''),
    viewport: [vw, vh], scrollY: Math.round(window.scrollY || 0),
    tabs, fileInputs, inputs, editables, buttons: buttonEls, publishBtn, flags, bodyText: bodyText.slice(0, 400),
  });
})()`

const SHELL_WAIT_EXPR =
  `/*dyt:shell*/(() => document.querySelectorAll('[class*="tab-item"], input[type="file"]').length > 0)()`
const IMAGE_INPUT_WAIT_EXPR = `/*dyt:image-input*/!!document.querySelector('input[type="file"][accept*="image"]')`
const VIDEO_INPUT_WAIT_EXPR =
  `/*dyt:video-input*/!!document.querySelector('input[type="file"][accept*="video"], input[type="file"]')`
const SUCCESS_WAIT_EXPR =
  `/*dyt:success*/(location.href.includes('/content/manage') || /发布成功|作品已发布|发布完成|提交成功/.test((document.body && document.body.innerText) || ''))`
const MANAGE_READY_EXPR =
  `/*dyt:manage-ready*/(document.body ? /作品\\s*[\\(（]\\s*\\d+\\s*[\\)）]/.test(document.body.innerText || '') : false)`

function editorWaitExpr(kind) {
  const sels = kind === 'video' ? [...PUBLISH_SELECTORS.titleVideo, ...PUBLISH_SELECTORS.editor] : [...PUBLISH_SELECTORS.titleImage, ...PUBLISH_SELECTORS.editor]
  return `/*dyt:editor-${kind}*/(() => { const sels = ${JSON.stringify(sels)}; return sels.some((s) => !!document.querySelector(s)) })()`
}

function imageTriggerExpr() {
  return `(() => {
    const t = [...document.querySelectorAll('button, [role="button"], div, span')].find((e) => {
      const x = (e.innerText || '').trim();
      const r = e.getBoundingClientRect();
      return (x === '上传图文' || x.includes('点击上传')) && r.width > 8 && r.height > 8;
    });
    if (t) t.click();
    return t ? 'ok' : 'none';
  })()`
}

function manageProbeExpr(title) {
  return `/*dyt:manage-info*/(() => {
    const body = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ');
    const m = body.match(/作品\\s*[\\(（]\\s*(\\d+)\\s*[\\)）]/);
    const T = ${JSON.stringify(String(title || '').trim())};
    return JSON.stringify({ href: String(location.href), count: m ? Number(m[1]) : null, titleFound: T ? body.includes(T) : null });
  })()`
}

/** 只读采集发布页/编辑器/管理页诊断快照（不写、不点） */
export async function readPublishDiagnostics(cdp, page) {
  try {
    const raw = await cdp.eval(page, DIAG_EXPR)
    if (typeof raw !== 'string') return { ok: false, error: 'diag-not-string' }
    const d = JSON.parse(raw)
    return d && typeof d === 'object' ? d : { ok: false, error: 'diag-not-object' }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

/** 诊断摘要（单行，给错误消息与日志） */
export function diagSummary(diag) {
  if (!diag) return '无诊断'
  if (diag.error) return '诊断失败:' + diag.error
  const f = diag.flags || {}
  const flags = Object.entries(f).filter(([, v]) => v).map(([k]) => k).join(',') || 'none'
  const files = (diag.fileInputs || []).map((x) => `accept=${String(x.accept || '').slice(0, 24)}${x.multiple ? ',multiple' : ''}`).join(';') || 'none'
  const tabs = (diag.tabs || []).join('/') || 'none'
  const inputs = (diag.inputs || []).map((x) => `${x.tag}:${x.placeholder || ''}`).slice(0, 4).join(' | ') || 'none'
  const btn = diag.publishBtn ? `${diag.publishBtn.text}${diag.publishBtn.disabled ? '(disabled)' : ''}` : 'none'
  return `url=${diag.href || '?'} tabs=[${tabs}] files=[${files}] inputs=[${inputs}] publishBtn=${btn} flags=${flags} body=${String(diag.bodyText || '').slice(0, 120)}`
}

function assertNotBlocked(diag) {
  if (!diag || diag.error) return
  const href = String(diag.href || '')
  if (diag.flags?.login || /[?&](?:from|redirect).*login|\/login(?:[?#]|$)|passport\.douyin/i.test(href)) {
    throw new PublishError('检测到未登录/登录过期，已停止发布：' + diagSummary(diag), 'ERR_LOGIN_REQUIRED', diag)
  }
  if (diag.flags?.risk) {
    throw new PublishError('检测到风控/安全验证提示，已停止发布：' + diagSummary(diag), 'ERR_RISK_BLOCKED', diag)
  }
}

function pickPlaceholderSelector(diag, sels) {
  const inputs = Array.isArray(diag?.inputs) ? diag.inputs : []
  for (const s of sels) {
    const m = s.match(/placeholder\*="([^"]+)"/)
    if (!m) continue
    if (inputs.some((x) => String(x.placeholder || '').includes(m[1]))) return s
  }
  return ''
}

function pickEditorSelector(diag) {
  const editables = Array.isArray(diag?.editables) ? diag.editables : []
  if (editables.length) return PUBLISH_SELECTORS.editor[0]
  const inputs = Array.isArray(diag?.inputs) ? diag.inputs : []
  for (const ph of ['简介', '正文', '描述']) {
    if (inputs.some((x) => x.tag === 'TEXTAREA' && String(x.placeholder || '').includes(ph))) {
      return `textarea[placeholder*="${ph}"]`
    }
  }
  return ''
}

/** 共用发布尾部：填标题/正文 → 失败带 code → 点发布 → 等成功态 → 管理页只读核对 */
async function finishPublish({ cdp, page, valid, dry, deps, log, timeoutMs, what }) {
  const isVideo = what === 'video'
  const titleSels = isVideo ? PUBLISH_SELECTORS.titleVideo : PUBLISH_SELECTORS.titleImage
  let diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (diag.flags?.uploadFailed) {
    throw new PublishError(
      `${isVideo ? '视频' : '图片'}上传失败（页面出现上传失败/格式不支持提示）：` + diagSummary(diag),
      'ERR_UPLOAD_FAILED',
      diag,
    )
  }

  if (valid.title) {
    const titleSel = pickPlaceholderSelector(diag, titleSels) || titleSels[0]
    try {
      await deps.fillInput(cdp, page, titleSel, valid.title)
      const got = await cdp.eval(
        page,
        `/*dyt:input-value*/(() => { const el = document.querySelector(${JSON.stringify(titleSel)}); return el ? String(el.value ?? '') : null })()`,
      )
      if (got !== valid.title) {
        throw new Error(`回读不一致（实际 ${got === null ? '无输入框' : got.length + ' 字'}）`)
      }
    } catch (e) {
      const d2 = await readPublishDiagnostics(cdp, page)
      throw new PublishError(
        `标题写入失败（选择器 ${titleSel}）：${String(e?.message ?? e)} ｜ ` + diagSummary(d2),
        'ERR_TITLE_FILL',
        d2,
      )
    }
    await log({ at: new Date().toISOString(), type: 'publish', stage: 'title-filled', dry, kind: what })
  }

  if (valid.body) {
    diag = await readPublishDiagnostics(cdp, page)
    const editorSel = pickEditorSelector(diag) || EDITOR_SELECTOR
    try {
      await deps.insertRichText(cdp, page, editorSel, valid.body)
    } catch (e) {
      const d2 = await readPublishDiagnostics(cdp, page)
      throw new PublishError(
        `正文写入失败（选择器 ${editorSel}）：${String(e?.message ?? e)} ｜ ` + diagSummary(d2),
        'ERR_BODY_FILL',
        d2,
      )
    }
    await log({ at: new Date().toISOString(), type: 'publish', stage: 'body-filled', dry, kind: what })
  }

  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      note: 'dry-run：标题/正文已填，未点发布（不提交、不真实发布）',
    }
  }

  // 发布按钮：必须存在、可见、非 disabled（禁用条件未真机实测，disabled 状态直接明确报错，不盲点）
  diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  const btnCandidates = (diag.buttons || []).filter(
    (b) => PUBLISH_SELECTORS.publishText.includes(b.text) && Number(b.width) > 8 && Number(b.width) <= 400,
  )
  const disabledBtn = btnCandidates.find((b) => b.disabled)
  const usableBtn = btnCandidates.find((b) => !b.disabled)
  if (!usableBtn && disabledBtn) {
    throw new PublishError('「发布」按钮处于禁用状态（可能必填项缺失/上传未完成）：' + diagSummary(diag), 'ERR_PUBLISH_DISABLED', diag)
  }
  const clickTargetText = usableBtn?.text || '发布'
  try {
    await deps.clickText(cdp, page, clickTargetText, { maxWidth: 400 })
  } catch (e) {
    throw new PublishError(
      '找不到可点的「发布」按钮：' + String(e?.message ?? e) + ' ｜ ' + diagSummary(diag),
      'ERR_PUBLISH_BUTTON_MISSING',
      diag,
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'publish-click', dry, kind: what, text: clickTargetText })

  const ok = await cdp.waitFor(page, SUCCESS_WAIT_EXPR, timeoutMs, 1000)
  diag = await readPublishDiagnostics(cdp, page)
  if (!ok) {
    if (diag.flags?.publishFailed) {
      throw new PublishError('点发布后页面提示发布失败：' + diagSummary(diag), 'ERR_PUBLISH_FAILED', diag)
    }
    assertNotBlocked(diag)
    throw new PublishError(
      `点了发布但页面没有进入内容管理/成功态（${Math.round(timeoutMs / 1000)} 秒内）：` + diagSummary(diag),
      'ERR_PUBLISH_TIMEOUT',
      diag,
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'submitted', dry, kind: what })

  // 只读核对管理列表：作品 (N) 与标题是否出现（不改任何状态）
  let manage = { checked: false, count: null, titleFound: null, href: '' }
  try {
    if (!String(diag.href || '').includes('/content/manage')) {
      await cdp.navigate(page, MANAGE_URL)
    }
    const ready = await cdp.waitFor(page, MANAGE_READY_EXPR, 15000, 1000)
    if (ready) {
      const raw = await cdp.eval(page, manageProbeExpr(valid.title))
      const info = JSON.parse(raw)
      manage = { checked: true, count: info.count ?? null, titleFound: info.titleFound ?? null, href: String(info.href || '') }
      await log({
        at: new Date().toISOString(),
        type: 'publish',
        stage: 'manage-check',
        dry,
        kind: what,
        count: manage.count,
        titleFound: manage.titleFound,
      })
    } else {
      manage.error = '管理页 15 秒内未出现「作品 (N)」计数'
    }
  } catch (e) {
    manage.error = String(e?.message ?? e).slice(0, 200)
  }
  const manageNote = manage.checked
    ? `管理页核对：作品 (${manage.count ?? '?'})` +
      (manage.titleFound === true ? '，标题已出现' : manage.titleFound === false ? '，标题未匹配（可能审核中/未刷新）' : '')
    : '管理页核对未完成（' + (manage.error || '未知') + '）'

  // 保守判定：/content/manage 或「发布成功」只是提交/审核中，不代表公开可见
  return {
    ok: true,
    dry: false,
    verified: false,
    unverified: true,
    calibrated: false,
    status: PUBLISH_STATUS,
    stage: 'submitted-review',
    title: valid.title,
    url: MANAGE_URL,
    manageChecked: manage.checked,
    manageCount: manage.count,
    manageTitleFound: manage.titleFound,
    note: `${isVideo ? '视频' : '图文'}作品已提交，处于审核中（保守判定 verified:false；真实上传/编辑器/发布键尚未真机确认，unverified）。${manageNote}。公开可见需去内容管理页人工核对`,
  }
}

/**
 * 图文作品发布主流程（2026-12-20 只读 DOM 校准；真实上传未实测，unverified）。
 * @param {object} o
 *   cdp          Cdp 实例
 *   post         { title, body, images }
 *   dry          干跑（默认 true）
 *   log          async (entry) => void  运行日志
 *   deps         可注入原语（测试用）：{ sleep, gotoPublishFresh, attachFiles, clickText, fillInput, insertRichText }
 */
export async function publishImageWork({ cdp, post, dry = true, log = async () => {}, deps = {} } = {}) {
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
  const d = { sleep, gotoPublishFresh, attachFiles, clickText, fillInput, insertRichText, ...deps }
  const page = await d.gotoPublishFresh(cdp)
  await d.sleep(3000)
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'page-open', dry, kind: 'image' })

  // 等发布页壳（2026-12-20 真机只读：tab-item 文本 发布视频/发布图文/发布全景视频/发布文章）
  const shellUp = await cdp.waitFor(page, SHELL_WAIT_EXPR, 15000, 500)
  let diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (!shellUp) {
    throw new PublishError('发布页未就绪（15 秒内没等到发布 tab 或上传输入框）：' + diagSummary(diag), 'ERR_PAGE_NOT_READY', diag)
  }

  // 切到「发布图文」
  try {
    await d.clickText(cdp, page, PUBLISH_SELECTORS.imageTabText, { maxWidth: 160 })
  } catch (e) {
    diag = await readPublishDiagnostics(cdp, page)
    throw new PublishError(
      '没找到「发布图文」入口（页面可能改版）：' + String(e?.message ?? e) + ' ｜ ' + diagSummary(diag),
      'ERR_IMAGE_TAB_MISSING',
      diag,
    )
  }
  await d.sleep(1500)

  // 等图片 file input（真机只读：切图文后页面同时存在视频 input 和图片 input，必须按 accept 选图片那个）
  const inputUp = await cdp.waitFor(page, IMAGE_INPUT_WAIT_EXPR, 10000, 500)
  diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (!inputUp || !(diag.fileInputs || []).some((x) => /image/i.test(String(x.accept || '')))) {
    throw new PublishError(
      '切到「发布图文」后没找到图片 file input（input[type=file][accept*="image"]）：' + diagSummary(diag),
      'ERR_IMAGE_INPUT_MISSING',
      diag,
    )
  }
  if (!(diag.fileInputs || []).find((x) => /image/i.test(String(x.accept || '')))?.multiple) {
    await log({ at: new Date().toISOString(), type: 'publish', stage: 'image-input-no-multiple', dry, kind: 'image' })
  }

  // 挂图（1–35 张）：精确选图片 input（不能取页面第一个 input，那个是视频）
  try {
    await d.attachFiles(cdp, page, imageTriggerExpr(), valid.images, { selector: PUBLISH_SELECTORS.imageFileInput })
  } catch (e) {
    diag = await readPublishDiagnostics(cdp, page)
    throw new PublishError('挂附件失败：' + String(e?.message ?? e) + ' ｜ ' + diagSummary(diag), 'ERR_ATTACH_FAILED', diag)
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'files-attached', dry, kind: 'image', count: valid.images.length })

  // 等编辑器出现（30 秒上限）
  const editorUp = await cdp.waitFor(page, editorWaitExpr('image'), 30000, 1000)
  diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (diag.flags?.uploadFailed) {
    throw new PublishError('图片上传失败（页面出现上传失败/格式不支持提示）：' + diagSummary(diag), 'ERR_UPLOAD_FAILED', diag)
  }
  if (!editorUp) {
    throw new PublishError('图片上传后编辑器没出现（30 秒内）。可能未登录、页面改版或上传失败：' + diagSummary(diag), 'ERR_UPLOAD_TIMEOUT', diag)
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'editor-up', dry, kind: 'image' })

  return finishPublish({
    cdp,
    page,
    valid,
    dry,
    deps: d,
    log,
    timeoutMs: 30000,
    what: 'image',
  })
}

/**
 * 视频作品发布主流程（2026-12-20 只读 DOM 校准上传入口；真实上传未实测，unverified；封面后置未接入）。
 * @param {object} o
 *   cdp          Cdp 实例
 *   post         { title, body, videos }
 *   dry          干跑（默认 true）
 *   deps         可注入原语（测试用）
 */
export async function publishVideoWork({ cdp, post, dry = true, log = async () => {}, deps = {} } = {}) {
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
  const d = { sleep, gotoPublishFresh, attachFiles, clickText, fillInput, insertRichText, ...deps }
  const page = await d.gotoPublishFresh(cdp)
  await d.sleep(3000)
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'page-open', dry, kind: 'video' })

  const shellUp = await cdp.waitFor(page, SHELL_WAIT_EXPR, 15000, 500)
  let diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (!shellUp) {
    throw new PublishError('发布页未就绪（15 秒内没等到发布 tab 或上传输入框）：' + diagSummary(diag), 'ERR_PAGE_NOT_READY', diag)
  }

  // 确保在「发布视频」tab（发布页默认就是它，tab 不在也不阻断）
  await d.clickText(cdp, page, PUBLISH_SELECTORS.videoTabText, { maxWidth: 160 }).catch(() => {})
  await d.sleep(800)

  // 等视频 file input（真机只读：默认 tab 下唯一 input，accept 为视频列表，multiple=false）
  const inputUp = await cdp.waitFor(page, VIDEO_INPUT_WAIT_EXPR, 10000, 500)
  diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  const videoInput = (diag.fileInputs || []).find((x) => /video/i.test(String(x.accept || ''))) || (diag.fileInputs || [])[0]
  if (!inputUp || !videoInput) {
    throw new PublishError(
      '没找到视频 file input（input[type=file][accept*="video"]）：' + diagSummary(diag),
      'ERR_VIDEO_INPUT_MISSING',
      diag,
    )
  }

  // input[type=file] 上传视频（1 个）
  try {
    await d.attachFiles(cdp, page, `(() => { const el = document.querySelector('input[type="file"][accept*="video"], input[type="file"]'); if (el) el.click(); return el ? 'ok' : 'none'; })()`, valid.videos.slice(0, 1), {
      selector: PUBLISH_SELECTORS.videoFileInput,
    })
  } catch (e) {
    diag = await readPublishDiagnostics(cdp, page)
    throw new PublishError('挂附件失败：' + String(e?.message ?? e) + ' ｜ ' + diagSummary(diag), 'ERR_ATTACH_FAILED', diag)
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'files-attached', dry, kind: 'video', count: 1 })

  // 等编辑器出现（上传可能很慢，120 秒上限）
  const editorUp = await cdp.waitFor(page, editorWaitExpr('video'), 120000, 1500)
  diag = await readPublishDiagnostics(cdp, page)
  assertNotBlocked(diag)
  if (diag.flags?.uploadFailed) {
    throw new PublishError('视频上传失败（页面出现上传失败提示）：' + diagSummary(diag), 'ERR_UPLOAD_FAILED', diag)
  }
  if (!editorUp) {
    throw new PublishError(
      '抖音视频上传后编辑器没出现（120 秒内）。可能未登录、视频还在转码或页面改版：' + diagSummary(diag),
      'ERR_UPLOAD_TIMEOUT',
      diag,
    )
  }
  await log({ at: new Date().toISOString(), type: 'publish', stage: 'editor-up', dry, kind: 'video' })

  const out = await finishPublish({
    cdp,
    page,
    valid,
    dry,
    deps: d,
    log,
    timeoutMs: 40000,
    what: 'video',
  })
  // 封面后置仍未接入（如实注明，不占位冒充）
  return {
    ...out,
    coverUpload: 'not-implemented',
    note: out.note + '；视频封面后置未接入（如实注明）',
  }
}
