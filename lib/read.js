// lib/read.js
/**
 * 只读层（L1）：搜索 / 作品详情 / 评论 / 博主 / 发现流。
 * 抖音 Web API 需要 a_bogus / msToken 等签名；只读路径已在 2026-12-20 登录态真机验证
 * （search/item、aweme/detail、comment/list、user/profile、aweme/post、tab/feed；见 reports 与 README）：
 *   A) 外部签名服务（settings.signServiceUrl，POST /sign，形态自定，未接入实现细节）
 *   B) CDP 页内 fetch 兜底（在 www.douyin.com 页面上下文里带 cookie 发请求；主路径）
 * 页面自身会补 a_bogus / msToken / verifyFp 等签名参数。
 * ============================================================================
 */
import { rateLimiter } from './http.js'

export const PAGE_HOST = 'https://www.douyin.com'

/**
 * 接口台账（面板与 README 同源）。
 * verified  : 2026-12-20 登录态真机实测可用
 * unverified: 路径/参数整理自公开资料，未实测（写/发布/互动）
 * cdp       : 依赖专用浏览器通道（登录态）
 * sign      : 依赖外部签名服务
 */
export const API_LEDGER = [
  { id: 'search/item', name: '搜索作品', api: 'GET /aweme/v1/web/search/item/?...&search_channel=aweme_video_web', access: 'cdp', status: 'verified' },
  { id: 'aweme/detail', name: '作品详情', api: 'GET /aweme/v1/web/aweme/detail/?...&request_source=600&origin_type=video_page', access: 'cdp', status: 'verified' },
  { id: 'comment/list', name: '作品评论', api: 'GET /aweme/v1/web/comment/list/', access: 'cdp', status: 'verified' },
  { id: 'user/profile', name: '博主资料', api: 'GET /aweme/v1/web/user/profile/other/?...&aid=6383&channel=channel_pc_web', access: 'cdp', status: 'verified' },
  { id: 'user/post', name: '博主作品列表', api: 'GET /aweme/v1/web/aweme/post/?...&aid=6383&channel=channel_pc_web', access: 'cdp', status: 'verified' },
  { id: 'tab/feed', name: '推荐/发现流', api: 'GET /aweme/v1/web/tab/feed/', access: 'cdp', status: 'verified' },
  { id: 'publish/image-cdp', name: '图文作品发布（CDP；2026-12-20 仅只读 DOM 校准，真实上传未实测）', api: 'creator.douyin.com/creator-micro/content/upload', access: 'cdp', status: 'unverified' },
  { id: 'publish/video-cdp', name: '视频作品发布（CDP；2026-12-20 仅只读 DOM 校准，真实上传未实测）', api: 'creator.douyin.com/creator-micro/content/upload', access: 'cdp', status: 'unverified' },
  { id: 'cookie/sessionid', name: '登录态探针', api: 'CDP Storage.getCookies（sessionid @ douyin.com）', access: 'cdp', status: 'verified' },
  { id: 'login/qr', name: '登录页二维码截取', api: 'CDP Page.captureScreenshot 按元素裁剪（2026-12-20 面板出码成功）', access: 'cdp', status: 'verified' },
]

// ── 结果规整（纯函数，可直接单测；返回结构按 2026-12-20 真机响应整理，已随真机校对） ──

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

/** 搜索结果条目 → 统一形状（aweme_info 或直接 item；按 2026-12-20 真机响应校对） */
export function parseSearchItem(raw = {}) {
  const it = raw.aweme_info ?? raw.aweme ?? raw
  const author = it.author ?? {}
  const stats = it.statistics ?? {}
  const video = it.video ?? {}
  const covers = video.cover_url_list ?? video.origin_cover_url_list ?? []
  return {
    id: String(it.aweme_id ?? raw.aweme_id ?? ''),
    title: clean(it.desc, 200),
    author: clean(author.nickname, 120),
    secUid: String(author.sec_uid ?? ''),
    likes: num(stats.digg_count),
    comments: num(stats.comment_count),
    collects: num(stats.collect_count),
    shares: num(stats.share_count),
    cover: String(Array.isArray(covers) ? covers[0] ?? '' : ''),
    at: num(it.create_time) > 0 ? new Date(num(it.create_time) * 1000).toISOString() : '',
  }
}

/** 作品详情 → 统一形状 */
export function parseAwemeDetail(raw = {}) {
  const it = raw?.aweme_detail ?? raw?.item_list?.[0] ?? {}
  return parseSearchItem(it)
}

/** 评论条目 → 统一形状 */
export function parseComment(raw = {}) {
  const user = raw.user ?? {}
  return {
    id: String(raw.cid ?? raw.id ?? ''),
    workId: String(raw.aweme_id ?? ''),
    user: clean(user.nickname, 120),
    secUid: String(user.sec_uid ?? ''),
    text: clean(raw.text, 600),
    likes: num(raw.digg_count),
    at: num(raw.create_time) > 0 ? new Date(num(raw.create_time) * 1000).toISOString() : '',
    ipLocation: clean(raw.ip_label, 40),
    subComments: num(raw.reply_comment_total),
  }
}

/** 博主资料 → 统一形状 */
export function parseUserProfile(raw = {}) {
  const u = raw?.user ?? raw?.data?.user ?? {}
  return {
    secUid: String(u.sec_uid ?? ''),
    nickname: clean(u.nickname, 120),
    desc: clean(u.signature, 300),
    followers: num(u.follower_count),
    following: num(u.following_count),
    works: num(u.aweme_count),
    likes: num(u.total_favorited),
    avatar: String(u.avatar_thumb?.url_list?.[0] ?? ''),
  }
}

/** 列表响应 → 条目数组 */
export function parseItemList(raw = {}) {
  const list =
    raw?.aweme_list ??
    raw?.data ??
    raw?.item_list ??
    raw?.aweme_details ??
    []
  return (Array.isArray(list) ? list : []).map(parseSearchItem).filter((x) => x.id)
}

// ── 读取器 ────────────────────────────────────────────────

/**
 * 创建只读读取器。主路径：CDP 页内 fetch（带登录 cookie 与页面环境）；
 * 可选外部签名服务（settings.signServiceUrl）→ 直连 GET。
 * @param {object} deps
 *   settings   规整后的设置（signServiceUrl / readPerMinute）
 *   getCdp     可选：async () => 已连接的 { cdp, page }（CDP 页内 fetch 模式）
 *   fetchImpl  测试注入（外部签名服务路径）
 */
export function createReader(deps = {}) {
  const settings = deps.settings && typeof deps.settings === 'object' ? deps.settings : {}
  const rate = deps.rate && typeof deps.rate.take === 'function' ? deps.rate : rateLimiter({ perMinute: settings.readPerMinute ?? 20 })
  const fetchImpl = deps.fetchImpl || null
  const getCdp = typeof deps.getCdp === 'function' ? deps.getCdp : null

  /** CDP 页内 fetch：在 www.douyin.com 页面上下文里发请求（带 cookie） */
  async function pageFetch(uri) {
    if (!getCdp) throw new Error('CDP 通道不可用，页内兜底失败')
    await rate.take()
    const { cdp, page } = await getCdp()
    const raw = await cdp.eval(page, `(async () => {
      try {
        const resp = await fetch(${JSON.stringify(PAGE_HOST + uri)}, {
          method: 'GET',
          credentials: 'include'
        });
        return JSON.stringify({ status: resp.status, body: await resp.text() });
      } catch (e) {
        return JSON.stringify({ status: 0, error: String(e && e.message || e) });
      }
    })()`)
    let parsed = null
    try {
      parsed = JSON.parse(String(raw))
    } catch {
      throw new Error('页内兜底返回不可解析')
    }
    if (parsed.error) throw new Error('页内兜底失败：' + parsed.error)
    if (Number(parsed.status) !== 200) throw new Error(`页内兜底 HTTP ${parsed.status}`)
    try {
      return JSON.parse(parsed.body)
    } catch {
      throw new Error('页内兜底返回不是 JSON：' + String(parsed.body).slice(0, 120))
    }
  }

  /** 外部签名服务直连（可选路径，形态未定，未接入实现细节——配了也不走） */
  async function directFetch() {
    throw new Error('外部签名服务路径未接入（抖音 Web 签名 a_bogus 形态未验证）；请使用 CDP 页内兜底或明确标记失败')
  }

  async function read(uri) {
    if (getCdp) {
      try {
        return await pageFetch(uri)
      } catch (e) {
        throw e
      }
    }
    return directFetch()
  }

  return {
    rate,
    /** 搜作品/用户（keyword 必填） */
    async search(keyword, { page = 1, pageSize = 20 } = {}) {
      const kw = String(keyword ?? '').trim()
      if (!kw) throw new Error('缺搜索词')
      const off = (Math.max(1, page) - 1) * Math.min(50, Math.max(1, pageSize))
      const uri = `/aweme/v1/web/search/item/?device_platform=webapp&aid=6383&channel=channel_pc_web&search_channel=aweme_video_web&enable_history=1&keyword=${encodeURIComponent(kw)}&search_source=normal_search&query_correct_type=1&is_filter_search=0&from_group_id=&disable_rs=0&offset=${off}&count=${Math.min(50, Math.max(1, pageSize))}&need_filter_settings=1&list_type=single&pc_search_top_1_params=${encodeURIComponent('{"enable_ai_search_top_1":1}')}`
      const j = await read(uri)
      return { raw: j, items: parseItemList(j) }
    },
    /** 作品详情（id 必填） */
    async video(id) {
      const nid = String(id ?? '').trim()
      if (!nid) throw new Error('缺作品 id')
      // 实测（2026-12-20 登录态）：详情接口需 aweme_id + request_source=600 + origin_type=video_page 等参数；页内 fetch 会自动补 a_bogus/msToken
      const j = await read(`/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${encodeURIComponent(nid)}&request_source=600&origin_type=video_page`)
      return { raw: j, note: parseAwemeDetail(j) }
    },
    /** 作品评论 */
    async comments(id, { cursor = 0, count = 20 } = {}) {
      const nid = String(id ?? '').trim()
      if (!nid) throw new Error('缺作品 id')
      const j = await read(
        `/aweme/v1/web/comment/list/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${encodeURIComponent(nid)}&cursor=${Math.max(0, Math.floor(Number(cursor) || 0))}&count=${Math.min(50, Math.max(1, Math.floor(Number(count) || 20)))}`,
      )
      const items = (Array.isArray(j?.comments) ? j.comments : []).map(parseComment).filter((x) => x.id)
      return {
        raw: j,
        items,
        cursor: num(j?.cursor),
        hasMore: j?.has_more === 1 || j?.has_more === true,
      }
    },
    /** 博主资料 + 最近作品 */
    async user(secUid, { count = 10 } = {}) {
      const uid = String(secUid ?? '').trim()
      if (!uid) throw new Error('缺博主 sec_user_id')
      // 实测（2026-12-20 登录态）：资料与作品列表都需要 aid=6383&channel=channel_pc_web；
      // 作品列表路径是 /aweme/v1/web/aweme/post/（/user/aweme/post/ 会 404 Unsupported path）
      const info = await read(`/aweme/v1/web/user/profile/other/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id=${encodeURIComponent(uid)}`)
      const posted = await read(
        `/aweme/v1/web/aweme/post/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id=${encodeURIComponent(uid)}&count=${Math.min(30, Math.max(1, Math.floor(Number(count) || 10)))}&max_cursor=0`,
      )
      return { raw: info, user: parseUserProfile(info), notes: parseItemList(posted) }
    },
    /** 推荐/发现流（最可能失败：需要登录态与签名；失败如实报错，不编造） */
    async feed({ count = 20 } = {}) {
      const j = await read(`/aweme/v1/web/tab/feed/?count=${Math.min(50, Math.max(1, Math.floor(Number(count) || 20)))}&refresh_type=1&device_platform=webapp`)
      return { raw: j, items: parseItemList(j) }
    },
  }
}
