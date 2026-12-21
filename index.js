// index.js
/**
 * douyin-tide —— 抖音潮（DSH 插件）
 * ============================================================================
 * 设计红线：
 *   ① 懒加载：激活时不发任何网络请求、不拉浏览器；状态检查只探端口，不 ensureChannel
 *   ② 写操作默认关：真实写需 dry:false + confirm:true + allowWrites:true，
 *      再过风控冷却 / 单飞锁 / 每日额度；失败如实报错，不写假成功
 *   ③ 输出无损：工具输出全部经 losslessJson()，路由全部 JSON.stringify 往返
 *   ④ 失败可见：未实测接口一律标 unverified（面板接口台账 / README 同源）
 * ============================================================================
 */
import { join, dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'

import { loadSettings, saveSettings, normalize, SESSION_ID_RE } from './lib/settings.js'
import { toToolParameters, losslessJson } from './lib/tools.js'
import { createLocks } from './lib/lock.js'
import { currentRisk, clearRisk, readRiskState } from './lib/risk.js'
import { appendRunLog, readRunLog } from './lib/runlog.js'
import { readHistory } from './lib/history.js'
import { readMemory } from './lib/memory.js'
import { dayKey, readDiary, readArchive, listArchiveMonths, listDiaryDates } from './lib/diary.js'
import { readPosts, appendPostRecord } from './lib/posts.js'
import {
  readPending,
  markDelivered,
  enqueue,
  canWake,
  readWakeState,
  saveWakeState,
  recordWake,
  appendWakeLog,
  inQuietHours,
  buildWakeText,
} from './lib/inbox.js'
import { Cdp, ensureChannel, channelVersion } from './lib/cdp.js'
import { LOGIN_URL, captureLoginQr, openLoginPage, findLoginTarget, detectPageHint } from './lib/loginqr.js'
import { judgeCookieList, probeCookies, recordLoginTransition } from './lib/cookies.js'
import { createReader, API_LEDGER } from './lib/read.js'
import {
  publishImageWork,
  publishVideoWork,
  checkWriteGate,
  countTodayPosts,
  validateImagePost,
  validateVideoPost,
  validateImageFiles,
  validateVideoFiles,
} from './lib/publish.js'
import { likeWork, favWork, commentWork } from './lib/interact.js'
import { runPatrol } from './lib/patrol.js'
import { sameOriginGuard, readBodyBuffer, checkBodyContentType } from './lib/http.js'
import {
  keyStatus,
  routeStatus,
  testModel,
  setModelKey,
  clearModelKey,
  bindUnboundModelKey,
  resolveModel,
} from './lib/model.js'

export const inject = ['tools']

/** 包根目录（不用 URL().pathname —— 中文路径会被百分号编码） */
const PKG_DIR = dirname(fileURLToPath(import.meta.url))

/** 输出渲染：统一成一段文本，模型和人看同一份 */
const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [
    {
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ],
}

/**
 * 数据目录解析：
 *   ① config.dataDir 显式指定 → 直接用；
 *   ② 默认：$DSH_HOME/douyin-tide（DSH_HOME 未设则 ~/.dsh/douyin-tide）——
 *      放在用户目录而不是 npm 包目录里，升级/重装插件不会把设置、密钥冲掉。
 *   ③ 专用浏览器 profile：<dataDir>/edge-profile/，登录态只存在那里。
 */
function defaultDataDir() {
  const envHome = String(process.env.DSH_HOME ?? '').trim()
  const dshHome = envHome && isAbsolute(envHome) ? envHome : join(homedir(), '.dsh')
  return join(dshHome, 'douyin-tide')
}
function dataDirOf(config) {
  const raw = String(config?.dataDir ?? '').trim()
  if (raw) return raw
  return defaultDataDir()
}

const oneLine = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n)

export function apply(ctx, config) {
  if (!ctx?.tools?.register) {
    console.warn('[douyin-tide] ctx.tools 不可用，工具未注册')
    return
  }

  const dataDir = dataDirOf(config)
  const locks = createLocks()

  /** 通道实例（懒建；port 变更时重建） */
  let cdpInstance = null
  let cdpPortUsed = 0
  async function getCdp(settings) {
    const port = Number(settings.cdpPort) || 9344
    if (!cdpInstance || cdpPortUsed !== port) {
      if (cdpInstance) await cdpInstance.close().catch(() => {})
      cdpInstance = new Cdp({ port, shotsDir: join(dataDir, 'shots') })
      cdpPortUsed = port
    }
    return cdpInstance
  }

  /** 确保 CDP 通道就绪（登录/真写/主动操作才调用；状态检查绝不调用） */
  async function ensureCdp(settings) {
    const port = Number(settings.cdpPort) || 9344
    const profileDir = join(dataDir, 'edge-profile')
    await ensureChannel({ port, profileDir })
    return getCdp(settings)
  }

  /** 当前登录态探针（需要通道已启动；通道没启动时返回 unknown，不拉浏览器） */
  async function loginState(settings, { launch = false } = {}) {
    const port = Number(settings.cdpPort) || 9344
    const ver = await channelVersion(port)
    if (!ver) {
      if (!launch) {
        return {
          login: false,
          unknown: true,
          channelUp: false,
          reason: `专用浏览器通道未启动（端口 ${port}）；打开登录页或点「刷新登录状态」后再查`,
        }
      }
      await ensureCdp(settings)
    }
    const cdp = await getCdp(settings)
    let page
    try {
      page = await cdp.findPage('douyin.com')
      if (!page) page = await cdp.openPage('https://www.douyin.com')
      await cdp.connect(page)
    } catch (e) {
      return { login: false, unknown: true, channelUp: true, reason: '通道已启动但读页面失败：' + String(e?.message ?? e) }
    }
    const cookies = await probeCookies(cdp, page)
    const judge = judgeCookieList(cookies)
    await recordLoginTransition(dataDir, judge.login).catch(() => {})
    return { login: judge.login, unknown: false, channelUp: true, reason: judge.reason || '' }
  }

  /** 只读读取器（懒建；不主动拉通道——CDP 页内 fetch 兜底需要登录态） */
  function getReader(settings) {
    return createReader({
      settings,
      getCdp: async () => {
        const cdp = await ensureCdp(settings)
        let page = await cdp.findPage('www.douyin.com')
        if (!page) page = await cdp.openPage('https://www.douyin.com')
        await cdp.connect(page)
        await sleepShort(800)
        return { cdp, page }
      },
    })
  }

  const sleepShort = (ms) => new Promise((r) => setTimeout(r, ms))

  /** 写操作公共闸（发布/互动共用）：闸门判定 → 失败抛错；通过返回 { dry } */
  async function writeGate(settings, { dry, confirm, kind = 'post', dailyCap = 0 } = {}) {
    const riskState = readRiskState(dataDir)
    const posts = kind === 'post' ? await readPosts(dataDir) : []
    const postsToday = kind === 'post' ? countTodayPosts(posts) : 0
    const g = checkWriteGate({
      dry,
      confirm,
      allowWrites: settings.allowWrites === true,
      settings,
      riskState,
      postsToday,
      kind,
      dailyCap: dailyCap || (kind === 'post' ? settings.postPerDay : 0),
    })
    if (!g.ok) {
      const err = new Error(g.message)
      err.gate = g.why
      throw err
    }
    return { dry: g.dry }
  }

  /** 互动写（点赞/收藏/评论）公共路径：开关（真实写才查）+ 闸门 + CDP 操作 + 记账 */
  async function doInteract(settings, kind, { id, text, dry, confirm }) {
    const caps = { like: 'likeOn', fav: 'favOn', comment: 'commentOn' }
    const daily = { like: 'likePerDay', fav: 'favPerDay', comment: 'commentPerDay' }
    const switchKey = caps[kind]
    const capKey = daily[kind]
    const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
    if (!wantDry && settings[switchKey] !== true) {
      const err = new Error(`${switchKey}=false（默认关）：请先在面板「设置 → 互动」打开对应开关`)
      err.gate = 'switch'
      throw err
    }
    const { dry: effDry } = await writeGate(settings, {
      dry: wantDry,
      confirm,
      kind: 'interact',
      dailyCap: capKey === 'likePerDay' ? settings.likePerDay : capKey === 'favPerDay' ? settings.favPerDay : settings.commentPerDay,
    })
    if (effDry) {
      return {
        ok: true,
        dry: true,
        kind,
        id: String(id ?? ''),
        note: '干跑：不执行任何页面操作；真实执行需 dry:false + confirm:true + allowWrites:true + 对应开关打开',
      }
    }
    if (!locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
    try {
      const cdp = await ensureCdp(settings)
      let result
      if (kind === 'like') result = await likeWork({ cdp, id, action: 'like' })
      else if (kind === 'fav') result = await favWork({ cdp, id, action: 'fav' })
      else result = await commentWork({ cdp, id, text })
      await appendRunLog(dataDir, {
        ts: new Date().toISOString(),
        type: `interact-${kind}`,
        ok: true,
        id: String(id ?? ''),
        unverified: true,
      }).catch(() => {})
      return losslessJson(result)
    } catch (e) {
      await appendRunLog(dataDir, {
        ts: new Date().toISOString(),
        type: `interact-${kind}`,
        ok: false,
        id: String(id ?? ''),
        error: String(e?.message ?? e).slice(0, 300),
      }).catch(() => {})
      throw e
    } finally {
      locks.release('write')
    }
  }

  // ── 工具注册 ────────────────────────────────────────────
  const register = (spec) => {
    try {
      ctx.tools.register(spec)
      return true
    } catch (e) {
      console.warn(`[douyin-tide] 注册 ${spec.name} 失败：${e?.message ?? e}`)
      return false
    }
  }

  // ── 登录态 ──────────────────────────────────────────────
  register({
    name: 'dy_me',
    description:
      '看当前抖音登录态（cookie 探针 sessionid，域 douyin.com）。只报登录与否，绝不回显 cookie 值。通道未启动时返回 unknown（不会拉起浏览器）。',
    parameters: toToolParameters({}),
    output: textOutput,
    async execute() {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings)
      return losslessJson({
        login: st.login,
        unknown: st.unknown === true,
        channelUp: st.channelUp === true,
        ...(st.reason ? { reason: st.reason } : {}),
        cookieName: 'sessionid',
        domain: 'douyin.com',
        note: '登录方式：面板「设置 → 账号」打开登录页，扫码/短信由使用者手动完成；登录态只存在专用浏览器 profile',
      })
    },
  })

  // ── 搜索 ────────────────────────────────────────────────
  register({
    name: 'dy_search',
    description:
      '在抖音搜视频/用户。返回标题、作者、secUid、赞数、作品 id 与封面（2026-12-20 登录态真机验证；失败会如实报错并给出原因）。',
    parameters: toToolParameters({
      q: { type: 'string', description: '搜索关键词', required: true },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 30。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const q = String(args?.q ?? '').trim()
      if (!q) throw new Error('缺搜索词')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 30)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { pageSize: n })
      if (r.items.length === 0) throw new Error('搜索返回 0 条（可能被风控/未登录/签名失败/结构变化）')
      return losslessJson({
        query: q,
        verified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((it) => ({
          id: it.id,
          title: it.title,
          author: it.author,
          secUid: it.secUid || '',
          likes: it.likes,
          cover: oneLine(it.cover, 200),
        })),
      })
    },
  })

  // ── 作品详情 ────────────────────────────────────────────
  register({
    name: 'dy_video',
    description:
'读一条抖音作品（视频/图文）的详情：标题、作者、secUid、互动数、封面/视频地址、发布时间。id 从 dy_search / dy_feed 拿（2026-12-20 登录态真机验证）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺作品 id')
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.video(id)
      const n = r.note
      if (!n.id) throw new Error('作品详情返回为空（可能未登录或结构变化）')
      return losslessJson({
        id: n.id,
        verified: true,
        title: n.title,
        author: n.author,
        secUid: n.secUid || '',
        likes: n.likes,
        collects: n.collects,
        comments: n.comments,
        shares: n.shares,
        cover: n.cover,
        at: n.at,
      })
    },
  })

  // ── 评论 ────────────────────────────────────────────────
  register({
    name: 'dy_comments',
    description: '读一条抖音作品的评论。返回用户、内容、赞数、时间（2026-12-20 登录态真机验证）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 50。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺作品 id')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 50)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.comments(id, { count: n })
      if (r.items.length === 0) throw new Error('评论返回 0 条（可能未登录或结构变化）')
      return losslessJson({
        id,
        verified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((c) => ({
          id: c.id,
          user: c.user,
          text: oneLine(c.text, 160),
          likes: c.likes,
          at: c.at,
          ...(c.ipLocation ? { ip: c.ipLocation } : {}),
        })),
        ...(r.hasMore ? { hasMore: true } : {}),
      })
    },
  })

  // ── 博主 ────────────────────────────────────────────────
  register({
    name: 'dy_user',
    description: '读一个博主的资料与最近作品列表。secUid 从 dy_search / dy_video 结果条目里拿（2026-12-20 登录态真机验证）。',
    parameters: toToolParameters({
      secUid: { type: 'string', description: '博主 sec_user_id', required: true },
      limit: { type: 'number', description: '最近作品返回几条，默认 5，最大 20。', default: 5 },
    }),
    output: textOutput,
    async execute(args) {
      const uid = String(args?.secUid ?? '').trim()
      if (!uid) throw new Error('缺博主 sec_user_id')
      const n = Math.min(Math.max(Number(args?.limit) || 5, 1), 20)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.user(uid, { count: n })
      return losslessJson({
        secUid: r.user.secUid || uid,
        verified: true,
        nickname: r.user.nickname,
        desc: r.user.desc,
        followers: r.user.followers,
        following: r.user.following,
        works: r.user.works,
        recent: r.notes.slice(0, n).map((it) => ({
          id: it.id,
          title: it.title,
          likes: it.likes,
        })),
      })
    },
  })

  // ── 发现流 ──────────────────────────────────────────────
  register({
    name: 'dy_feed',
    description:
      '读抖音推荐/发现流。需要登录态与签名（2026-12-20 登录态真机验证；失败会如实报错，不编造数据）；建议先用 dy_search。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '返回前几条，默认 8，最大 30。', default: 8 },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Number(args?.limit) || 8, 1), 30)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.feed({ count: n })
      if (r.items.length === 0) throw new Error('发现流返回 0 条（可能未登录或被风控）')
      return losslessJson({
        verified: true,
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((it) => ({
          id: it.id,
          title: it.title,
          author: it.author,
          likes: it.likes,
        })),
      })
    },
  })

  // ── 图文发布 ────────────────────────────────────────────
  register({
    name: 'dy_post_image',
    description:
      '发一条抖音图文作品。默认干跑（dry=true，只做本地校验不发布、不开页面）；真实发布需 dry:false + confirm:true，且面板「写闸门」已打开（allowWrites），并过风控冷却/单飞锁/每日额度。标题 ≤30 字可空（超长报错不静默截断）；正文上限按页面实际（未实测，保守 1000 字，超限报错）；图 1–35 张（2026-12-20 只读 DOM 校准：发布页写「最多支持上传35张图片，图片格式不支持gif格式」，gif 拒收；本地路径必须是 dataDir 或 settings.imageRoots 下的普通文件，拒绝符号链接/目录，校验图片魔数，单张 ≤20MB）。上传走 input[type=file][accept*="image"]（页面同时有视频 input，不能取第一个）；点「发布」后等 /content/manage 或「发布成功」，再只读核对内容管理页「作品 (N)」计数——这只代表提交/审核中，插件保守判定 verified:false；真实上传/编辑器/发布键未经真机确认（unverified），失败带 code（如 ERR_IMAGE_TAB_MISSING/ERR_UPLOAD_TIMEOUT/ERR_PUBLISH_TIMEOUT）+诊断。',
    parameters: toToolParameters({
      title: { type: 'string', description: '作品标题，≤30 字（可空；超长直接报错）' },
      body: { type: 'string', description: '作品正文，保守上限 1000 字（页面上限未实测）' },
      images: {
        type: 'array',
        description: '本地图片路径列表，1–35 张（页面注明不支持 gif）；须位于 dataDir 或 settings.imageRoots 内（普通文件，非符号链接，单张 ≤20MB）',
        required: true,
      },
      dry: { type: 'boolean', description: '干跑（默认 true：只做本地校验，不打开页面、不上传图片、不点发布）', default: true },
      confirm: { type: 'boolean', description: '真实发布确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const images = Array.isArray(args?.images) ? args.images.map(String) : []
      const settings = await loadSettings(dataDir)
      const dry = args?.dry === undefined || args?.dry === null ? settings.dryRunDefault !== false : Boolean(args.dry)
      // 先做无副作用的参数校验（不联网不开页面）
      const baseValid = validateImagePost({ title: String(args?.title ?? ''), body: String(args?.body ?? ''), images })
      const checkedImages = await validateImageFiles(baseValid.images, { dataDir, imageRoots: settings.imageRoots })
      const valid = { ...baseValid, images: checkedImages }
      const { dry: effDry } = await writeGate(settings, { dry, confirm: args?.confirm === true, kind: 'post' })
      if (locks.isHeld('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      if (!locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      try {
        if (effDry) {
          // 干跑：只做本地校验，不联网、不打开页面
          const record = await appendPostRecord(dataDir, {
            kind: 'image',
            dry: true,
            ok: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            images: valid.images.length,
            note: '干跑：本地校验通过，未联网、未打开页面、未发布',
          })
          await appendRunLog(dataDir, { ts: record.at, type: 'publish', kind: 'image', dry: true, ok: true }).catch(() => {})
          return losslessJson({
            ok: true,
            dry: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            images: valid.images.length,
            note: '干跑完成：本地校验通过。真实发布需 dry:false + confirm:true + 面板写闸门打开',
          })
        }
        const cdp = await ensureCdp(settings)
        const result = await publishImageWork({ cdp, post: valid, dry: false })
        const record = await appendPostRecord(dataDir, {
          kind: 'image',
          dry: false,
          ok: result.ok === true,
          verified: result.verified === true,
          stage: result.stage ?? '',
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          url: result.url ?? '',
          note: result.note ?? '',
        })
        await appendRunLog(dataDir, { ts: record.at, type: 'publish', kind: 'image', dry: false, ok: record.ok, verified: record.verified }).catch(() => {})
        // 唤醒队列：发布结果入队（wakeTypes=publish）
        await enqueue(dataDir, [{
          type: 'publish',
          id: record.id,
          title: valid.title,
          text: record.ok ? `图文作品已提交（审核中）：《${valid.title}》` : `图文发布失败：《${valid.title}》`,
        }]).catch(() => {})
        return losslessJson(result)
      } catch (e) {
        // 失败也记（不丢现场摘要），但不写假成功
        await appendPostRecord(dataDir, {
          kind: 'image',
          dry: effDry,
          ok: false,
          verified: false,
          title: valid.title,
          bodyLength: valid.body.length,
          images: valid.images.length,
          error: String((e?.code ? '[' + e.code + '] ' : '') + (e?.message ?? e)).slice(0, 600),
          note: '发布失败，现场摘要见 error',
        }).catch(() => {})
        throw e
      } finally {
        locks.release('write')
      }
    },
  })

  // ── 视频发布 ────────────────────────────────────────────
  register({
    name: 'dy_post_video',
    description:
      '发一条抖音视频作品（1 个视频文件）。默认干跑（dry=true，只做本地校验不发布、不开页面）；真实发布需 dry:false + confirm:true + allowWrites:true，并过风控冷却/单飞锁/每日额度。标题 ≤30 字可空（超长报错）；正文同图文；视频须为 dataDir 或 settings.videoRoots 下的普通文件（拒绝符号链接/目录，校验容器魔数 MP4/MOV/AVI/WebM/MKV/FLV，大小上限默认 500MB 可配置）。2026-12-20 只读 DOM 校准：上传走 input[type=file][accept*="video"]（multiple=false，默认「发布视频」tab）。上传后等编辑器最长 120 秒，超时明确报错。封面后置未接入（如实注明）。点「发布」后等 /content/manage 或「发布成功」并只读核对管理页作品数，判定保守 verified:false；真实上传/编辑器/发布键未经真机确认（unverified），失败带 code+诊断。',
    parameters: toToolParameters({
      title: { type: 'string', description: '作品标题，≤30 字（可空；超长直接报错）' },
      body: { type: 'string', description: '作品正文，保守上限 1000 字（页面上限未实测）' },
      video: { type: 'string', description: '本地视频路径（1 个）；须位于 dataDir 或 settings.videoRoots 内（普通文件，非符号链接）', required: true },
      dry: { type: 'boolean', description: '干跑（默认 true：只做本地校验，不打开页面、不上传视频、不点发布）', default: true },
      confirm: { type: 'boolean', description: '真实发布确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const videos = [String(args?.video ?? '').trim()].filter(Boolean)
      const settings = await loadSettings(dataDir)
      const dry = args?.dry === undefined || args?.dry === null ? settings.dryRunDefault !== false : Boolean(args.dry)
      const baseValid = validateVideoPost({ title: String(args?.title ?? ''), body: String(args?.body ?? ''), videos })
      const checkedVideos = await validateVideoFiles(baseValid.videos, {
        dataDir,
        videoRoots: settings.videoRoots,
        maxBytes: (Number(settings.videoMaxMb) || 500) * 1024 * 1024,
      })
      const valid = { ...baseValid, videos: checkedVideos }
      const { dry: effDry } = await writeGate(settings, { dry, confirm: args?.confirm === true, kind: 'post' })
      if (locks.isHeld('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      if (!locks.tryAcquire('write')) throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      try {
        if (effDry) {
          const record = await appendPostRecord(dataDir, {
            kind: 'video',
            dry: true,
            ok: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            videos: valid.videos.length,
            note: '干跑：本地校验通过，未联网、未打开页面、未发布',
          })
          await appendRunLog(dataDir, { ts: record.at, type: 'publish', kind: 'video', dry: true, ok: true }).catch(() => {})
          return losslessJson({
            ok: true,
            dry: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            videos: valid.videos.length,
            note: '干跑完成：本地校验通过。真实发布需 dry:false + confirm:true + 面板写闸门打开',
          })
        }
        const cdp = await ensureCdp(settings)
        const result = await publishVideoWork({ cdp, post: valid, dry: false })
        const record = await appendPostRecord(dataDir, {
          kind: 'video',
          dry: false,
          ok: result.ok === true,
          verified: result.verified === true,
          stage: result.stage ?? '',
          title: valid.title,
          bodyLength: valid.body.length,
          videos: valid.videos.length,
          url: result.url ?? '',
          note: result.note ?? '',
        })
        await appendRunLog(dataDir, { ts: record.at, type: 'publish', kind: 'video', dry: false, ok: record.ok, verified: record.verified }).catch(() => {})
        await enqueue(dataDir, [{
          type: 'publish',
          id: record.id,
          title: valid.title,
          text: record.ok ? `视频作品已提交（审核中）：《${valid.title}》` : `视频发布失败：《${valid.title}》`,
        }]).catch(() => {})
        return losslessJson(result)
      } catch (e) {
        await appendPostRecord(dataDir, {
          kind: 'video',
          dry: effDry,
          ok: false,
          verified: false,
          title: valid.title,
          bodyLength: valid.body.length,
          videos: valid.videos.length,
          error: String((e?.code ? '[' + e.code + '] ' : '') + (e?.message ?? e)).slice(0, 600),
          note: '发布失败，现场摘要见 error',
        }).catch(() => {})
        throw e
      } finally {
        locks.release('write')
      }
    },
  })

  // ── 互动（默认关） ──────────────────────────────────────
  register({
    name: 'dy_like',
    description:
      '给一条抖音作品点赞。默认关（likeOn=false）；真实执行需面板打开点赞开关且 dry:false + confirm:true + allowWrites:true。CDP 页面操作，选择器未实测（unverified），找不到按钮会如实报错。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'like', { id: String(args?.id ?? ''), dry: args?.dry, confirm: args?.confirm === true })
    },
  })

  register({
    name: 'dy_fav',
    description:
      '收藏一条抖音作品。默认关（favOn=false）；真实执行需面板打开收藏开关且 dry:false + confirm:true + allowWrites:true。CDP 页面操作，未实测（unverified）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'fav', { id: String(args?.id ?? ''), dry: args?.dry, confirm: args?.confirm === true })
    },
  })

  register({
    name: 'dy_comment',
    description:
      '在一条抖音作品下发表评论。默认关（commentOn=false）；真实执行需面板打开评论开关且 dry:false + confirm:true + allowWrites:true。CDP 页面操作，未实测（unverified）。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
      text: { type: 'string', description: '评论内容（≤500 字）', required: true },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      return doInteract(settings, 'comment', { id: String(args?.id ?? ''), text: String(args?.text ?? ''), dry: args?.dry, confirm: args?.confirm === true })
    },
  })

  // ── 唤醒队列 ────────────────────────────────────────────
  register({
    name: 'dy_inbox_pending',
    description:
      '查看唤醒通道收集的待处理事件（发布结果 / 巡检新发现）。mark=true 时把返回条目标记为已投递；处理完用 dy_inbox_ack 确认。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '最多返回几条，默认 20，1..50。', default: 20 },
      mark: { type: 'boolean', description: '是否把返回条目标记为已投递，默认 false。', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Math.floor(Number(args?.limit)) || 20, 1), 50)
      const pending = await readPending(dataDir)
      const slice = pending.items.slice(0, n)
      const items = slice.map((it) => ({
        seq: Number(it.seq) || 0,
        id: String(it.id ?? ''),
        type: it.type,
        at: String(it.at ?? ''),
        ...(it.title ? { title: String(it.title) } : {}),
        text: String(it.text ?? ''),
      }))
      const doMark = args?.mark === true || args?.mark === 'true'
      if (doMark && items.length) await markDelivered(dataDir, items.map((it) => it.id))
      return losslessJson({ total: pending.items.length, shown: items.length, items })
    },
  })

  register({
    name: 'dy_inbox_ack',
    description: '确认处理完某些待处理事件，把它们从队列移除。ids 来自 dy_inbox_pending。',
    parameters: toToolParameters({
      ids: { type: 'array', description: '要确认的 pending id 列表（必填，不能为空数组）', required: true },
    }),
    output: textOutput,
    async execute(args) {
      const raw = args?.ids
      if (!Array.isArray(raw) || raw.length === 0) throw new Error('ids 必填且不能为空数组')
      const ids = raw.map((x) => String(x ?? '').trim()).filter(Boolean)
      if (!ids.length) throw new Error('ids 必填且不能为空数组')
      const r = await markDelivered(dataDir, ids)
      return losslessJson({ ok: true, acked: r.removed, pending: r.pending })
    },
  })

  // ── 面板路由 ────────────────────────────────────────────
  ctx.effect(() => {
    let dispose = null
    const mount = (server) => {
      try {
        dispose = mountRoutes(server, { dataDir, ctx, locks, ensureCdp, loginState, getReader, getCdp })
      } catch (e) {
        console.warn('[douyin-tide] 挂路由失败：' + (e?.message ?? e))
      }
    }
    try {
      const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
      if (early && typeof early.register === 'function') mount(early)
      else if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          const late = webCtx.get('webServer')
          if (late && typeof late.register === 'function') mount(late)
        })
      } else {
        console.warn('[douyin-tide] 没有 webServer 也无法 inject，面板数据路由未挂')
      }
    } catch (e) {
      console.warn('[douyin-tide] webServer 挂载异常：' + (e?.message ?? e))
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // ── 自动巡检定时器（每分钟自判该不该跑） ────────────────
  ctx.effect(() => {
    const tick = async () => {
      let settings
      try {
        settings = await loadSettings(dataDir)
      } catch (e) {
        console.warn('[douyin-tide] 读设置失败：' + (e?.message ?? e))
        return
      }
      if (settings.autoPaused || inQuietHours(settings.quietHours)) return
      if (settings.autoRun && !locks.isHeld('patrol')) {
        try {
          const due = await patrolDue(dataDir, settings)
          if (due && locks.tryAcquire('patrol')) {
            try {
              const reader = getReader(settings)
              let model = null
              if (settings.modelOn && (settings.smartPick || settings.valueNote || settings.smartDiary)) {
                try {
                  model = resolveModel(settings, undefined, dataDir)
                } catch {
                  model = null // 模型不可用回退模板，巡检照跑
                }
              }
              const r = await runPatrol({ reader, dataDir, settings, manual: false, model })
              console.log(`[douyin-tide] 巡检完成：${r.lastResult}`)
            } finally {
              locks.release('patrol')
            }
          }
        } catch (e) {
          console.warn('[douyin-tide] 巡检失败：' + (e?.message ?? e))
        }
      }
    }
    const timer = setInterval(tick, 60_000)
    const boot = setTimeout(tick, 20_000)
    return () => {
      clearInterval(timer)
      clearTimeout(boot)
    }
  })

  // ── 唤醒通道（独立递归 setTimeout，间隔每轮重读） ────────
  ctx.effect(() => {
    let stopped = false
    let timer = null
    let inFlight = false
    let fails = 0
    let nextAllowedAt = 0

    const schedule = (ms) => {
      if (stopped) return
      timer = setTimeout(tick, Math.max(1000, ms))
      if (timer && typeof timer.unref === 'function') timer.unref()
    }

    const tick = async () => {
      if (stopped || inFlight) return
      inFlight = true
      let baseIntervalMs = 45_000
      try {
        const settings = await loadSettings(dataDir)
        const sec = Math.max(20, Math.min(300, Number(settings.wakeIntervalSec) || 45))
        baseIntervalMs = sec * 1000

        if (!settings.wakeOn) {
          fails = 0
          return
        }
        // wakePaused 只暂停投递，不停轮询入队（队列采集在入队侧，无需网络）
        if (settings.autoPaused || inQuietHours(settings.quietHours)) return
        if (!SESSION_ID_RE.test(String(settings.wakeSessionId || ''))) return
        if (Date.now() < nextAllowedAt) return

        // 上一轮 prompt 成功但 mark 失败：先补记账
        let wst = await readWakeState(dataDir)
        if (wst.pendingMark && Array.isArray(wst.pendingMark.ids) && wst.pendingMark.ids.length) {
          try {
            await markDelivered(dataDir, wst.pendingMark.ids)
            wst.pendingMark = null
            await saveWakeState(dataDir, wst)
          } catch (e) {
            await appendWakeLog(dataDir, {
              type: 'error',
              sessionId: settings.wakeSessionId,
              why: '补记 pending 标记失败：' + String(e?.message ?? e),
            }).catch(() => {})
            return
          }
        }

        const pend = await readPending(dataDir)
        const types = Array.isArray(settings.wakeTypes) ? settings.wakeTypes : ['publish', 'patrol']
        const items = pend.items.filter((it) => types.includes(it?.type))
        const gate = canWake({ settings, state: wst, now: new Date(), pendingCount: items.length })
        if (!gate.ok) {
          if (items.length > 0 && (gate.why === 'gap' || gate.why === 'hourly')) {
            await appendWakeLog(dataDir, {
              type: 'skip',
              sessionId: settings.wakeSessionId,
              count: items.length,
              why: gate.why,
            }).catch(() => {})
          }
          return
        }

        const sc = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        if (!sc || typeof sc.prompt !== 'function') {
          // 无 sessionController：记 409 明确错误，不假装投递
          wst.lastResult = '无 sessionController（409）'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, {
            type: 'skip',
            sessionId: settings.wakeSessionId,
            count: items.length,
            why: 'no-sessionController',
          }).catch(() => {})
          fails += 1
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }

        // 目标会话正在跑 → 跳过本轮，事件留在队列里
        if (typeof sc.state === 'function') {
          try {
            const st = await sc.state({ sessionId: settings.wakeSessionId }, AbortSignal.timeout(8000))
            if (st && st.running === true) {
              await appendWakeLog(dataDir, {
                type: 'skip',
                sessionId: settings.wakeSessionId,
                count: items.length,
                why: 'running',
              }).catch(() => {})
              return
            }
          } catch {
            /* 读不到状态也继续，prompt 失败会留痕 */
          }
        }

        const shown = items.slice(0, Math.max(1, Math.min(10, Number(settings.wakeMaxItems) || 3)))
        const text = buildWakeText({ count: items.length, items: shown, maxItems: settings.wakeMaxItems })
        const ids = items.map((it) => String(it.id))
        const now = new Date()
        const requestId = 'douyin-tide-wake-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
        try {
          await sc.prompt(
            {
              requestId,
              sessionId: settings.wakeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
            AbortSignal.timeout(20000),
          )
        } catch (e) {
          fails += 1
          const msg = String(e?.message ?? e)
          wst.lastError = '唤醒失败：' + msg
          wst.lastResult = '唤醒失败'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, {
            type: 'error',
            sessionId: settings.wakeSessionId,
            count: items.length,
            why: msg,
          }).catch(() => {})
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }

        // 投递成功才记账 + 标已投递；mark 失败留 pendingMark 下轮补
        wst = await recordWake(dataDir, wst, { at: now, count: items.length })
        try {
          await markDelivered(dataDir, ids)
        } catch (e) {
          wst.pendingMark = { ids, at: now.toISOString() }
          await saveWakeState(dataDir, wst).catch(() => {})
        }
        await appendWakeLog(dataDir, {
          type: 'wake',
          sessionId: settings.wakeSessionId,
          count: items.length,
          text,
        }).catch(() => {})
        fails = 0
        nextAllowedAt = 0
      } catch (e) {
        fails += 1
        nextAllowedAt = Date.now() + Math.min(15 * 60_000, 120_000 * 2 ** Math.min(fails, 6))
        console.warn('[douyin-tide] 唤醒轮次异常：' + (e?.message ?? e))
      } finally {
        inFlight = false
        const delay = Date.now() < nextAllowedAt ? nextAllowedAt - Date.now() : baseIntervalMs
        schedule(delay)
      }
    }

    schedule(20_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  })
}

/** 巡检是否到期（间隔 + 每天轮数，从运行日志推断） */
async function patrolDue(dataDir, settings) {
  const runs = await readRunLog(dataDir, { limit: 48 })
  const patrolRuns = runs.filter((r) => r && r.type === 'patrol')
  const gapMin = Math.max(5, Number(settings.autoEveryMinutes) || 120)
  const last = patrolRuns[0]?.ts ? new Date(patrolRuns[0].ts).getTime() : 0
  if (last && Date.now() - last < gapMin * 60_000) return false
  const runsMax = Number(settings.runsPerDay) || 0
  if (runsMax > 0) {
    const p = (n) => String(n).padStart(2, '0')
    const today = `${new Date().getFullYear()}-${p(new Date().getMonth() + 1)}-${p(new Date().getDate())}`
    const todayRuns = patrolRuns.filter((r) => String(r.ts ?? '').startsWith(today)).length
    if (todayRuns >= runsMax) return false
  }
  return true
}

// ── 面板数据 ──────────────────────────────────────────────
let stateCache = { at: 0, value: null }

async function buildState(deps) {
  const { dataDir, ensureCdp, loginState, getReader } = deps
  const settings = await loadSettings(dataDir)
  const port = Number(settings.cdpPort) || 9344
  const ver = await channelVersion(port) // 只探端口，绝不拉浏览器
  const channelUp = Boolean(ver)

  let account = { login: false, unknown: true, channelUp }
  if (channelUp) {
    try {
      account = await loginState(settings)
    } catch (e) {
      account = { login: false, unknown: true, channelUp: true, reason: String(e?.message ?? e).slice(0, 200) }
    }
  } else {
    account.reason = `专用浏览器通道未启动（端口 ${port}）；面板首屏不拉起浏览器`
  }

  const rk = currentRisk(dataDir)
  const settings2 = settings
  const history = await readHistory(dataDir)
  const posts = await readPosts(dataDir)
  const memory = await readMemory(dataDir, { limit: 60 })
  const today = dayKey()
  const diary = await readDiary(dataDir, today)
  const months = await listArchiveMonths(dataDir)
  const dates = await listDiaryDates(dataDir)
  const runlog = await readRunLog(dataDir, { limit: 20 })
  const pend = await readPending(dataDir)
  const wst = await readWakeState(dataDir)

  const totalItems = history.length
  const pickedCount = history.filter((e) => e.picked === true).length
  const days = new Set(history.map((e) => e.date).filter(Boolean)).size
  const okPosts = posts.filter((r) => r.ok === true && r.dry !== true).length
  const dryPosts = posts.filter((r) => r.dry === true).length
  const STEP = 200
  const xp = totalItems * 10 + okPosts * 15 + days * 20

  const kw = new Map()
  for (const e of history) {
    const k = String(e.keyword ?? '').trim() || '未标'
    kw.set(k, (kw.get(k) || 0) + 1)
  }
  const keywords = [...kw.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n)

  const now = new Date()
  const week = []
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(now.getTime())
    dt.setHours(12, 0, 0, 0)
    dt.setDate(dt.getDate() - i)
    const key = dayKey(dt)
    week.push({ date: key, n: history.filter((e) => e.date === key).length })
  }

  const items = history.slice(-120).reverse().map((e) => ({
    id: e.id,
    date: e.date,
    at: e.at,
    title: e.title,
    author: e.author,
    likes: e.likes,
    cover: e.cover,
    url: e.url,
    keyword: e.keyword,
    picked: e.picked,
    liked: e.liked,
    faved: e.faved,
    commented: e.commented,
    valueNote: e.valueNote,
  }))

  return {
    ok: true,
    version: await pkgVersion(),
    account,
    channel: {
      up: channelUp,
      port,
      profileDir: 'edge-profile（dataDir 下）',
      hint: channelUp ? '' : '打开登录页或真实发布时会自动拉起专用浏览器；首屏不拉',
    },
    config: settings2,
    stats: {
      xp,
      step: STEP,
      level: Math.floor(xp / STEP) + 1,
      xpIn: xp % STEP,
      days,
      items: totalItems,
      picked: pickedCount,
      posts: okPosts,
      dryPosts,
      keywords,
      week,
    },
    risk: {
      cooling: Boolean(rk.cooling),
      until: rk.until || '',
      reason: rk.reason || '',
      remainingMs: Number(rk.remainingMs) || 0,
      cooldownMinutes: Number(settings.riskCooldownMinutes) || 30,
    },
    items,
    memory,
    diary: { date: today, text: diary.content, exists: diary.exists, dates, months },
    posts: posts.slice(-40).reverse(),
    runlog,
    wake: {
      on: !!settings.wakeOn,
      sessionId: settings.wakeSessionId || '',
      pending: pend.items.length,
      lastWakeAt: wst.lastWakeAt || '',
      lastResult: wst.lastResult || '',
      lastError: wst.lastError || '',
      paused: !!settings.wakePaused,
      autoPaused: !!settings.autoPaused,
      quietHours: settings.quietHours || '',
    },
    modelStatus: keyStatus(settings, { dataDir, profile: settings.modelProfile }),
    ledger: API_LEDGER,
    notImplemented: {
      coverUpload: '视频封面后置：未接入（如实注明）',
      signService: '外部签名服务路径未接入实现细节（抖音 a_bogus 签名形态未验证）',
      wakeTypesAvailable: ['publish', 'patrol'],
    },
    at: new Date().toISOString(),
  }
}

let pkgVersionPromise = null
function pkgVersion() {
  if (!pkgVersionPromise) {
    pkgVersionPromise = readFile(join(PKG_DIR, 'package.json'), 'utf8')
      .then((t) => String(JSON.parse(t).version ?? ''))
      .catch(() => '0.0.0')
  }
  return pkgVersionPromise
}

/** 列出可见会话（负责会话下拉用）；拿不到返回 null，不假装成功 */
async function listSessionBriefs(ctx) {
  try {
    const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
    if (!sc || typeof sc.list !== 'function') return null
    const value = await sc.list({}, AbortSignal.timeout(8000))
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map((s) => ({
        sessionId: String(s?.sessionId || ''),
        title: String(s?.projections?.values?.title ?? ''),
        running: s?.running === true,
        updatedAt: Number(s?.updatedAt) || 0,
      }))
      .filter((s) => s.sessionId)
  } catch (e) {
    console.warn('[douyin-tide] 列会话失败：' + (e?.message ?? e))
    return null
  }
}

/** 唤醒状态对外形状 */
function wakeStateOf(settings, wst, pendingCount) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const st = wst && typeof wst === 'object' ? wst : {}
  return {
    wakeOn: !!s.wakeOn,
    wakeSessionId: s.wakeSessionId || '',
    wakeIntervalSec: Number(s.wakeIntervalSec) || 45,
    wakeTypes: Array.isArray(s.wakeTypes) ? s.wakeTypes : ['publish', 'patrol'],
    wakeMaxItems: Number(s.wakeMaxItems) || 3,
    wakeMinGapSec: Number(s.wakeMinGapSec ?? 60) || 0,
    wakeMaxPerHour: Number(s.wakeMaxPerHour ?? 20) || 0,
    wakePaused: !!s.wakePaused,
    autoPaused: !!s.autoPaused,
    quietHours: s.quietHours || '',
    pending: Number(pendingCount) || 0,
    lastWakeAt: st.lastWakeAt || '',
    lastResult: st.lastResult || '',
    lastError: st.lastError || '',
    source: 'settings',
  }
}

const WAKE_PATCH_KEYS = [
  'wakeOn',
  'wakeSessionId',
  'wakeIntervalSec',
  'wakeTypes',
  'wakeMaxItems',
  'wakeMinGapSec',
  'wakeMaxPerHour',
  'wakePaused',
]

/**
 * 挂路由。DSH webServer 契约：register({ kind:'exact', path, handler })，
 * handler 是 Node 风格 (req,res) => void；GET/HEAD 之外也走 handler。
 */
function mountRoutes(server, deps) {
  const { dataDir, ctx, locks, ensureCdp, loginState, getReader, getCdp } = deps

  const send = (res, data, status = 200) => {
    const payload = JSON.stringify(data)
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }
    if (res && typeof res.writeHead === 'function' && typeof res.end === 'function') {
      res.writeHead(status, headers)
      res.end(payload)
      return
    }
    if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
      res.statusCode = status
      res.setHeader('content-type', headers['content-type'])
      res.setHeader('cache-control', headers['cache-control'])
      res.end(payload)
      return
    }
    throw new Error('webServer handler 收到的 res 不是 Node ServerResponse')
  }

  const route = (fn) => async (req, res) => {
    try {
      // 纵深防御：非 GET/HEAD 请求做同源校验（Origin/Referer 与 Host 必须一致）。
      // 注：DSH webServer 是否自带宿主级鉴权未能在本环境核实（unverified）；
      // 本层在宿主有/无鉴权两种情况下都成立（双重校验不冲突）。
      const method = (req?.method || 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        const originErr = sameOriginGuard(req)
        if (originErr) return send(res, { error: originErr }, 403)
      }
      // 请求体读取带字节上限（默认 2MB，超限 413），防内存滥用
      let raw = ''
      try {
        raw = await readBodyBuffer(req, 2 * 1024 * 1024)
      } catch (e) {
        return send(res, { error: String(e?.message ?? e) }, 413)
      }
      let body = {}
      if (raw.trim()) {
        if (method !== 'GET' && method !== 'HEAD') {
          const ctErr = checkBodyContentType(req)
          if (ctErr) return send(res, { error: ctErr }, 415)
        }
        try {
          body = JSON.parse(raw)
        } catch {
          return send(res, { error: 'body 不是合法 JSON' }, 400)
        }
      }
      const url = new URL(req?.url ?? '/', 'http://127.0.0.1')
      const out = await fn({ body, req, url, method: (req?.method || 'GET').toUpperCase() })
      send(res, out?.body ?? out, out?.status ?? 200)
    } catch (e) {
      send(res, { error: String(e?.message ?? e).slice(0, 600) }, 500)
    }
  }

  /** 面板/工具共用的发布闸门链（kind: image|video） */
  async function doPublish(settings, kind, body) {
    const isVideo = kind === 'video'
    const rawFiles = isVideo
      ? [String(body?.video ?? '').trim()].filter(Boolean)
      : Array.isArray(body?.images)
        ? body.images.map(String)
        : []
    const dry = body?.dry === undefined ? settings.dryRunDefault !== false : Boolean(body.dry)
    const baseValid = isVideo
      ? validateVideoPost({ title: String(body?.title ?? ''), body: String(body?.body ?? ''), videos: rawFiles })
      : validateImagePost({ title: String(body?.title ?? ''), body: String(body?.body ?? ''), images: rawFiles })
    const checkedFiles = isVideo
      ? await validateVideoFiles(baseValid.videos, {
          dataDir,
          videoRoots: settings.videoRoots,
          maxBytes: (Number(settings.videoMaxMb) || 500) * 1024 * 1024,
        })
      : await validateImageFiles(baseValid.images, { dataDir, imageRoots: settings.imageRoots })
    const valid = { ...baseValid, [isVideo ? 'videos' : 'images']: checkedFiles }
    const riskState = readRiskState(dataDir)
    const posts = await readPosts(dataDir)
    const g = checkWriteGate({
      dry,
      confirm: body?.confirm === true,
      allowWrites: settings.allowWrites === true,
      settings,
      riskState,
      postsToday: countTodayPosts(posts),
      kind: 'post',
      dailyCap: settings.postPerDay,
    })
    if (!g.ok) return { status: 400, body: { ok: false, why: g.why, error: g.message } }
    if (!locks.tryAcquire('write')) return { status: 409, body: { ok: false, error: '有写操作正在进行（单飞锁占用中），稍后再试' } }
    try {
      if (g.dry) {
        // 干跑：本地校验 + 记录，不联网不开页面
        await appendPostRecord(dataDir, {
          kind,
          dry: true,
          ok: true,
          verified: false,
          title: valid.title,
          bodyLength: valid.body.length,
          ...(isVideo ? { videos: valid.videos.length } : { images: valid.images.length }),
          note: '干跑：本地校验通过，未联网、未打开页面、未发布',
        })
        stateCache = { at: 0, value: null }
        return {
          body: {
            ok: true,
            dry: true,
            verified: false,
            title: valid.title,
            bodyLength: valid.body.length,
            ...(isVideo ? { videos: valid.videos.length } : { images: valid.images.length }),
            note: '干跑完成。真实发布需取消勾选「干跑」并勾选「我确认发布」且写闸门打开',
          },
        }
      }
      const cdp = await ensureCdp(settings)
      const result = isVideo
        ? await publishVideoWork({ cdp, post: valid, dry: false })
        : await publishImageWork({ cdp, post: valid, dry: false })
      const record = await appendPostRecord(dataDir, {
        kind,
        dry: false,
        ok: result.ok === true,
        verified: result.verified === true,
        stage: result.stage ?? '',
        title: valid.title,
        bodyLength: valid.body.length,
        ...(isVideo ? { videos: valid.videos.length } : { images: valid.images.length }),
        url: result.url ?? '',
        note: result.note ?? '',
      })
      await enqueue(dataDir, [{
        type: 'publish',
        id: record.id,
        title: valid.title,
        text: record.ok ? `${isVideo ? '视频' : '图文'}作品已提交（审核中）：《${valid.title}》` : `${isVideo ? '视频' : '图文'}发布失败：《${valid.title}》`,
      }]).catch(() => {})
      stateCache = { at: 0, value: null }
      return { body: result }
    } catch (e) {
      await appendPostRecord(dataDir, {
        kind,
        dry: g.dry,
        ok: false,
        verified: false,
        title: valid.title,
        bodyLength: valid.body.length,
        ...(isVideo ? { videos: valid.videos.length } : { images: valid.images.length }),
        error: String((e?.code ? '[' + e.code + '] ' : '') + (e?.message ?? e)).slice(0, 600),
        note: '发布失败，现场摘要见 error',
      }).catch(() => {})
      stateCache = { at: 0, value: null }
      throw e
    } finally {
      locks.release('write')
    }
  }

  const routes = {
    // ── 面板整包（首屏不拉浏览器） ──
    '/__dy/state': route(async () => {
      const now = Date.now()
      if (stateCache.value && now - stateCache.at < 30000) return { body: stateCache.value }
      const value = await buildState(deps)
      stateCache = { at: now, value }
      return { body: value }
    }),

    // ── 设置（GET 读 / POST 写；模型密钥只写不回显） ──
    '/__dy/settings': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') return { body: await loadSettings(dataDir) }
      const b = body && typeof body === 'object' ? body : {}
      const { modelApiKey, clearModelKey: clearKey, ...rest } = b
      let keySaved = false
      const cur = await loadSettings(dataDir)
      if (clearKey === true) await clearModelKey(dataDir)
      if (typeof modelApiKey === 'string' && modelApiKey.trim()) {
        // 密钥必须绑定到明确的非 auto 线路；auto 下手填直接拒绝（防未绑定密钥被任意 provider 误用）
        const requested = rest.modelProvider !== undefined ? rest.modelProvider : cur.modelProvider
        if (!['qwen', 'zhipu', 'custom'].includes(requested)) {
          return {
            status: 400,
            body: {
              error:
                '自动线路（auto）使用 DSH profile 与 ~/.dsh/.env 的密钥；要手填密钥请先把模型线路选为 Qwen / 智谱 / 自定义',
            },
          }
        }
        setModelKey(dataDir, modelApiKey.trim(), requested)
        keySaved = true
      }
      if (rest.modelProvider === 'auto' && ['qwen', 'zhipu', 'custom'].includes(cur.modelProvider)) {
        try {
          bindUnboundModelKey(dataDir, cur.modelProvider)
        } catch {
          /* 迁移失败不阻塞设置保存 */
        }
      }
      const next = await saveSettings(dataDir, rest)
      stateCache = { at: 0, value: null }
      return { body: { ...next, keySaved } }
    }),

    // ── 登录 ──
    '/__dy/login/status': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9344
      const ver = await channelVersion(port)
      if (!ver) {
        return {
          body: {
            ok: true,
            channelUp: false,
            port,
            login: false,
            unknown: true,
            reason: `通道未启动（端口 ${port}）；面板首屏不拉起浏览器，点「扫码登录」或「打开登录页」后再查`,
          },
        }
      }
      const st = await loginState(settings)
      return { body: { ok: true, channelUp: true, port, ...st } }
    }),

    // 面板扫码：确保专用 Edge 登录页 → 截二维码 PNG（只读，不扫码不登录；2026-12-20 面板出码真机验证）
    '/__dy/login/start': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9344
      const loginUrl = body?.page === 'main' ? 'https://www.douyin.com/' : LOGIN_URL
      try {
        await ensureCdp(settings)
        const r = await captureLoginQr({ port, loginUrl })
        if (!r || !r.ok) {
          return { body: { ok: false, error: String((r && r.error) || '截取登录二维码失败'), port } }
        }
        stateCache = { at: 0, value: null }
        return {
          body: {
            ok: true,
            qr: r.qr,
            qrHash: r.qrHash || '',
            width: r.width || 0,
            height: r.height || 0,
            hint: r.hint || '',
            verified: true,
            port,
            reused: !!r.reused,
            url: loginUrl,
          },
        }
      } catch (e) {
        return { body: { ok: false, error: String(e?.message ?? e).slice(0, 200), port } }
      }
    }),

    // 面板每 2 秒轮询：只查登录态 + 登录页是否还在（不截图，避免窗口最小化/缩放时反复超时）；二维码由 start 刷新
    '/__dy/login/poll': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9344
      const channelUp = Boolean(await channelVersion(port).catch(() => null))
      if (!channelUp) {
        return {
          body: {
            ok: true,
            state: 'need_open',
            port,
            login: false,
            cookiePresent: false,
            verified: false,
            error: `专用 Edge 通道未启动（端口 ${port}）：请重新点「扫码登录」`,
          },
        }
      }
      let st
      try {
        st = await loginState(settings)
      } catch (e) {
        return {
          body: {
            ok: true,
            state: 'need_open',
            port,
            login: false,
            cookiePresent: false,
            verified: false,
            error: String(e?.message ?? e).slice(0, 160),
          },
        }
      }
      const common = {
        login: !!st.login,
        cookiePresent: !!st.login,
        verified: false,
        user: null,
        ...(st.reason ? { error: String(st.reason).slice(0, 160) } : {}),
      }
      if (st.login) {
        stateCache = { at: 0, value: null }
        return { body: { ...common, ok: true, state: 'ok', port, message: '扫码登录成功' } }
      }
      let targets
      try {
        const cdp = await getCdp(settings)
        targets = await cdp.pages()
      } catch (e) {
        return { body: { ...common, ok: true, state: 'need_open', port, error: String(e?.message ?? e).slice(0, 160) } }
      }
      const target = findLoginTarget(targets)
      if (!target) {
        return {
          body: {
            ...common,
            ok: true,
            state: 'need_open',
            port,
            error: '登录页已不在（可能被关闭）；请重新点「扫码登录」或「打开登录页」',
          },
        }
      }
      // 只报等待 + 页面提示；不在这里截图。截图在 /login/start（首次出码/定时刷新）里做，轮询永远快
      let hint = ''
      try {
        const cdp = await getCdp(settings)
        const txt = await cdp.eval(target, "String(document.body ? document.body.innerText : '').slice(0, 900)")
        hint = detectPageHint(txt)
      } catch { /* 读不到页面提示不影响登录态 */ }
      return { body: { ...common, ok: true, state: 'waiting', port, hint } }
    }),

    '/__dy/login/open': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9344
      const loginUrl = body?.page === 'main' ? 'https://www.douyin.com/' : LOGIN_URL
      try {
        await ensureCdp(settings)
        const r = await openLoginPage({ port, loginUrl })
        if (!r || !r.ok) {
          return { body: { ok: false, error: String((r && r.error) || '打开抖音登录页失败'), port } }
        }
        return {
          body: {
            ok: true,
            opened: true,
            reused: !!r.reused,
            port,
            url: loginUrl,
            note: r.reused
              ? '登录页已打开：可回面板点「扫码登录」扫面板里的二维码，或在这个专用 Edge 窗口里自行扫码/短信登录'
              : '已用专用 Edge profile 打开抖音登录页；可回面板点「扫码登录」扫面板里的二维码，或在这个窗口里自行登录（本插件不会读取你的密码，也不会替你点登录）',
          },
        }
      } catch (e) {
        return { body: { ok: false, error: String(e?.message ?? e).slice(0, 200), port } }
      }
    }),

    '/__dy/login/check': route(async () => {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings, { launch: true })
      return { body: { ok: true, ...st } }
    }),

    // ── 发布 ──
    '/__dy/publish': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return doPublish(settings, 'image', body)
    }),

    '/__dy/publish/video': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return doPublish(settings, 'video', body)
    }),

    '/__dy/posts': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 40)
      const n = Math.max(1, Math.min(200, Number.isFinite(nRaw) ? Math.floor(nRaw) : 40))
      const posts = await readPosts(dataDir)
      return { body: { ok: true, total: posts.length, items: posts.slice(-n).reverse() } }
    }),

    // ── 只读接口（verified，失败如实报） ──
    '/__dy/search': route(async ({ url }) => {
      const q = String(url.searchParams.get('q') ?? '').trim()
      if (!q) return { status: 400, body: { error: 'q 必填' } }
      const nRaw = Number(url.searchParams.get('n') || 10)
      const n = Math.max(1, Math.min(30, Number.isFinite(nRaw) ? Math.floor(nRaw) : 10))
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { pageSize: n })
      return { body: { ok: true, verified: true, query: q, items: r.items.slice(0, n) } }
    }),

    '/__dy/video': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.video(id)
      return { body: { ok: true, verified: true, note: r.note } }
    }),

    '/__dy/comments': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.comments(id)
      return { body: { ok: true, verified: true, items: r.items.slice(0, 30), cursor: r.cursor, hasMore: r.hasMore } }
    }),

    '/__dy/user': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.user(id, { count: 10 })
      return { body: { ok: true, verified: true, user: r.user, notes: r.notes } }
    }),

    '/__dy/feed': route(async () => {
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.feed({ count: 12 })
      return { body: { ok: true, verified: true, items: r.items.slice(0, 12) } }
    }),

    // ── 历史 / 记忆 / 日记 ──
    '/__dy/history': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 120)
      const n = Math.max(1, Math.min(1000, Number.isFinite(nRaw) ? Math.floor(nRaw) : 120))
      const items = await readHistory(dataDir)
      return { body: { ok: true, total: items.length, items: items.slice(-n).reverse() } }
    }),

    '/__dy/memory': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 60)
      const n = Math.max(1, Math.min(500, Number.isFinite(nRaw) ? Math.floor(nRaw) : 60))
      const items = await readMemory(dataDir, { limit: n })
      return { body: { ok: true, items } }
    }),

    '/__dy/diary': route(async ({ url }) => {
      const date = String(url.searchParams.get('date') ?? '').trim()
      const r = await readDiary(dataDir, date)
      const dates = await listDiaryDates(dataDir)
      return { body: { ok: true, ...r, dates } }
    }),

    '/__dy/diary/archive': route(async ({ url }) => {
      const month = String(url.searchParams.get('month') ?? '').trim()
      const months = await listArchiveMonths(dataDir)
      if (month) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
          return { status: 400, body: { error: 'month 格式应为 YYYY-MM' } }
        }
        const r = await readArchive(dataDir, month)
        return { body: { ok: true, months, month, content: r.content, exists: r.exists } }
      }
      const latest = months[0] || ''
      const r = latest ? await readArchive(dataDir, latest) : { content: '', exists: false }
      return { body: { ok: true, months, month: latest, content: r.content, exists: Boolean(latest && r.exists) } }
    }),

    // ── 运行日志 / 风控 ──
    '/__dy/runlog': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 20)
      const n = Math.max(1, Math.min(100, Number.isFinite(nRaw) ? Math.floor(nRaw) : 20))
      const entries = await readRunLog(dataDir, { limit: n })
      return { body: { ok: true, entries } }
    }),

    '/__dy/risk': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = currentRisk(dataDir)
      return {
        body: {
          ok: true,
          cooling: Boolean(r.cooling),
          until: r.until || '',
          reason: r.reason || '',
          remainingMs: Number(r.remainingMs) || 0,
          cooldownMinutes: Number(settings.riskCooldownMinutes) || 30,
        },
      }
    }),

    '/__dy/risk/clear': route(async () => {
      clearRisk(dataDir, { by: 'manual' })
      const r = currentRisk(dataDir)
      stateCache = { at: 0, value: null }
      return { body: { ok: true, risk: r } }
    }),

    // ── 巡检（手动） ──
    '/__dy/patrol': route(async () => {
      if (!locks.tryAcquire('patrol')) return { status: 409, body: { error: '巡检正在进行中，稍后再试' } }
      try {
        const settings = await loadSettings(dataDir)
        if (settings.autoPaused) return { status: 400, body: { error: '总闸（autoPaused）开启中，自动与手动巡检都已暂停' } }
        if (inQuietHours(settings.quietHours)) return { status: 400, body: { error: '静默时段中，巡检暂停' } }
        const reader = getReader(settings)
        let model = null
        if (settings.modelOn && (settings.smartPick || settings.valueNote)) {
          try {
            model = resolveModel(settings, undefined, dataDir)
          } catch {
            model = null
          }
        }
        const r = await runPatrol({ reader, dataDir, settings, manual: true, model })
        stateCache = { at: 0, value: null }
        return {
          body: {
            ok: true,
            message: r.lastResult,
            pool: r.pool,
            fresh: r.fresh,
            picked: r.picked,
            errors: r.errors,
          },
        }
      } finally {
        locks.release('patrol')
      }
    }),

    // ── 唤醒 ──
    '/__dy/wake': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') {
        const settings = await loadSettings(dataDir)
        const wst = await readWakeState(dataDir)
        const pend = await readPending(dataDir)
        const sessions = await listSessionBriefs(ctx)
        const out = {
          ok: true,
          state: wakeStateOf(settings, wst, pend.items.length),
          sessions,
        }
        if (sessions === null) out.sessionsError = '读不到会话列表（sessionController 不可用或列出失败）'
        return { body: out }
      }
      const cur = await loadSettings(dataDir)
      const patch = {}
      for (const k of WAKE_PATCH_KEYS) {
        if (body && typeof body === 'object' && k in body) patch[k] = body[k]
      }
      const next = normalize(patch, cur)
      if (next.wakeOn === true) {
        if (!SESSION_ID_RE.test(next.wakeSessionId)) {
          return { status: 400, body: { error: '开启唤醒前需要绑定合法的负责会话（session-... 格式）' } }
        }
        const sessions = await listSessionBriefs(ctx)
        if (sessions !== null && !sessions.some((s) => s.sessionId === next.wakeSessionId)) {
          return { status: 400, body: { error: '负责会话不存在：' + next.wakeSessionId } }
        }
      }
      const saved = await saveSettings(dataDir, patch)
      stateCache = { at: 0, value: null }
      const wst = await readWakeState(dataDir)
      const pend = await readPending(dataDir)
      return { body: { ok: true, state: wakeStateOf(saved, wst, pend.items.length) } }
    }),

    '/__dy/wake/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const sid = String(settings.wakeSessionId || '').trim()
      if (!sid) return { status: 400, body: { error: '还没绑定负责会话（wakeSessionId）' } }
      if (!SESSION_ID_RE.test(sid)) {
        return { status: 400, body: { error: '负责会话 id 不合法（需要 session-... 格式）' } }
      }
      const sessions = await listSessionBriefs(ctx)
      if (sessions !== null && !sessions.some((s) => s.sessionId === sid)) {
        return { status: 400, body: { error: '负责会话不存在：' + sid } }
      }
      const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
      if (!sc || typeof sc.prompt !== 'function') {
        return { status: 409, body: { error: 'sessionController 不可用，无法发送测试唤醒' } }
      }
      if (typeof sc.state === 'function') {
        try {
          const st = await sc.state({ sessionId: sid }, AbortSignal.timeout(8000))
          if (st && st.running === true) {
            return { status: 409, body: { error: '负责会话正在运行，稍后再试' } }
          }
        } catch {
          /* 读不到状态不拦测试 */
        }
      }
      const requestId =
        'douyin-tide-test-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
      await sc.prompt(
        {
          requestId,
          sessionId: sid,
          mode: 'queue',
          content: [{ type: 'text', text: '抖音潮：唤醒通道测试（来自面板）' }],
        },
        AbortSignal.timeout(20000),
      )
      return { body: { ok: true, sent: true, sessionId: sid } }
    }),

    // ── 模型 ──
    '/__dy/model/status': route(async () => {
      const settings = await loadSettings(dataDir)
      const ks = keyStatus(settings, { dataDir, profile: settings.modelProfile })
      return { body: { ok: true, ...ks } }
    }),

    '/__dy/model/routes': route(async () => {
      const settings = await loadSettings(dataDir)
      return { body: routeStatus(settings, { dataDir, profile: settings.modelProfile }) }
    }),

    '/__dy/model/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = await testModel(settings, { dataDir, profile: settings.modelProfile })
      return {
        body: {
          ok: r.ok === true,
          ...(r.ok ? { reply: r.reply, provider: r.provider, model: r.model, routeSource: r.routeSource, ms: r.ms } : {}),
          ...(r.error ? { error: r.error } : {}),
          ms: r.ms,
        },
      }
    }),

    // ── 互动（面板手动按钮；开关默认关） ──
    '/__dy/like': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'like', {
          id: String(body?.id ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),

    '/__dy/fav': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'fav', {
          id: String(body?.id ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),

    '/__dy/comment': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return {
        body: await doInteractPublic(settings, locks, deps, 'comment', {
          id: String(body?.id ?? ''),
          text: String(body?.text ?? ''),
          dry: body?.dry,
          confirm: body?.confirm === true,
        }),
      }
    }),
  }

  const disposers = []
  for (const [path, handler] of Object.entries(routes)) {
    try {
      const d = server.register({ kind: 'exact', path, handler })
      if (typeof d === 'function') disposers.push(d)
    } catch (e) {
      console.warn(`[douyin-tide] 注册路由 ${path} 失败：${e?.message ?? e}`)
    }
  }
  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 卸载失败不影响主流程 */
      }
    }
  }
}

/** 面板互动入口（与工具同一条闸门链；dry/confirm 从面板显式传） */
async function doInteractPublic(settings, locks, deps, kind, { id, text, dry, confirm }) {
  if (!id) throw new Error('缺作品 id')
  const caps = { like: 'likeOn', fav: 'favOn', comment: 'commentOn' }
  const daily = { like: 'likePerDay', fav: 'favPerDay', comment: 'commentPerDay' }
  const switchKey = caps[kind]
  const capKey = daily[kind]
  if (settings[switchKey] !== true) {
    const err = new Error(`${switchKey}=false（默认关）：请先在面板「设置 → 互动」打开对应开关`)
    err.gate = 'switch'
    throw err
  }
  const wantDry = dry === undefined || dry === null ? true : Boolean(dry)
  if (!wantDry) {
    if (confirm !== true) throw new Error('真实互动需要 confirm:true（面板上对应「我确认」勾选）')
    if (settings.allowWrites !== true) throw new Error('写总闸未打开（allowWrites=false）')
    const riskState = readRiskState(deps.dataDir)
    const untilMs = riskState ? Date.parse(String(riskState.until ?? '')) : NaN
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      throw new Error(`风控冷却中（至 ${riskState.until}），拒绝写操作且不联网`)
    }
  }
  if (wantDry) {
    return {
      ok: true,
      dry: true,
      kind,
      id,
      note: '干跑：未执行任何页面操作',
    }
  }
  if (locks.isHeld('write') || !locks.tryAcquire('write')) {
    throw new Error('有写操作正在进行（单飞锁占用中），稍后再试')
  }
  try {
    const cdp = await deps.ensureCdp(settings)
    let result
    if (kind === 'like') result = await likeWork({ cdp, id, action: 'like' })
    else if (kind === 'fav') result = await favWork({ cdp, id, action: 'fav' })
    else result = await commentWork({ cdp, id, text })
    await appendRunLog(deps.dataDir, { ts: new Date().toISOString(), type: `interact-${kind}`, ok: true, id, unverified: true }).catch(() => {})
    return result
  } finally {
    locks.release('write')
  }
}
