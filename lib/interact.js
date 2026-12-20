// lib/interact.js
/**
 * 互动层（L2）：点赞 / 收藏 / 评论。
 * 全部走 CDP 页面操作，全部未实测（unverified）：
 *   · 在作品页（www.douyin.com/video/<id> 或 /note/<id>）找互动按钮后真鼠标点
 *   · 选择器与按钮位置未校准（候选 data-e2e 属性与常见 class），找不到时如实报错，绝不假装成功
 *   · 开关（likeOn/favOn/commentOn）默认关；真实写同发布走三重闸门 + 冷却 + 额度
 * ============================================================================
 */
import { gotoPublishFresh } from './cdp.js'
import { sleep } from './http.js'

export const WORK_PAGE_URL = 'https://www.douyin.com/video/'

/** 候选选择器：按优先级试，全部找不到就报「未找到（选择器未验证）」 */
const SELECTORS = {
  like: [
    '[data-e2e="feed-like-active"]',
    '[data-e2e="feed-like-icon"]',
    '[data-e2e="video-like-icon"]',
    'div[data-e2e*="like"]',
  ],
  fav: [
    '[data-e2e="feed-collect-active"]',
    '[data-e2e="feed-collect-icon"]',
    '[data-e2e="video-collect-icon"]',
    'div[data-e2e*="collect"]',
  ],
  commentInput: [
    '[data-e2e="comment-input"]',
    'textarea[placeholder*="说说你的想法"]',
    'div[contenteditable="true"][data-e2e*="comment"]',
    'form [contenteditable="true"]',
  ],
  commentSubmit: [
    '[data-e2e="comment-send-btn"]',
    'button[class*="send"]',
    'div[data-e2e*="send"]',
  ],
}

/** 作品页地址：纯数字/字母 id 直接拼，其它字符 encode；非法 id 报错 */
export function workUrl(id) {
  const s = String(id ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(s)) throw new Error('作品 id 不合法（只允许字母数字_-）')
  return WORK_PAGE_URL + encodeURIComponent(s)
}

async function clickFirstMatch(cdp, page, selectors, label) {
  for (const sel of selectors) {
    try {
      const rect = await cdp.eval(page, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return 'none';
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return 'invisible';
        return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
      })()`)
      if (typeof rect === 'string' && rect.startsWith('[')) {
        const [x, y] = JSON.parse(rect)
        await cdp.connect(page)
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
        await sleep(100)
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
        await sleep(80)
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
        await sleep(500)
        return sel
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error(`${label}失败：页面上没找到互动按钮（选择器未验证且页面可能改版），未做任何写操作`)
}

/** 打开作品页（fresh，避免 SPA 僵页） */
async function openWorkPage(cdp, id) {
  return gotoPublishFresh(cdp, workUrl(id))
}

async function guardLogin(cdp, page) {
  const href = String((await cdp.eval(page, 'location.href')) ?? '')
  if (href.includes('/login') || href.includes('passport.douyin.com')) {
    throw new Error('未登录：浏览器被重定向到登录页，请先在面板「设置 → 账号」完成登录')
  }
}

/**
 * 点赞 / 取消点赞（action=like|unlike）。未验证：只保证找不到按钮时如实报错。
 */
export async function likeWork({ cdp, id, action = 'like' } = {}) {
  const nid = String(id ?? '').trim()
  if (!nid) throw new Error('缺作品 id')
  const page = await openWorkPage(cdp, nid)
  await sleep(4000)
  await guardLogin(cdp, page)
  const sel = await clickFirstMatch(cdp, page, SELECTORS.like, action === 'unlike' ? '取消点赞' : '点赞')
  return { ok: true, unverified: true, id: nid, action, selector: sel, note: 'CDP 页面点击已执行；是否生效未验证，请在页面上人工确认' }
}

/**
 * 收藏 / 取消收藏（action=fav|unfav）。未验证，语义同点赞。
 */
export async function favWork({ cdp, id, action = 'fav' } = {}) {
  const nid = String(id ?? '').trim()
  if (!nid) throw new Error('缺作品 id')
  const page = await openWorkPage(cdp, nid)
  await sleep(4000)
  await guardLogin(cdp, page)
  const sel = await clickFirstMatch(cdp, page, SELECTORS.fav, action === 'unfav' ? '取消收藏' : '收藏')
  return { ok: true, unverified: true, id: nid, action, selector: sel, note: 'CDP 页面点击已执行；是否生效未验证，请在页面上人工确认' }
}

/**
 * 评论作品。未验证；正文 ≤500 字（保守上限），评论框找不到就如实报错。
 */
export async function commentWork({ cdp, id, text } = {}) {
  const nid = String(id ?? '').trim()
  const t = String(text ?? '').trim()
  if (!nid) throw new Error('缺作品 id')
  if (!t) throw new Error('评论内容为空')
  if (t.length > 500) throw new Error(`评论超长：${t.length} 字，本插件保守上限 500 字`)
  const page = await openWorkPage(cdp, nid)
  await sleep(4000)
  await guardLogin(cdp, page)
  // 聚焦评论框并注入文本
  let focused = false
  for (const sel of SELECTORS.commentInput) {
    try {
      const r = await cdp.eval(page, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return 'no-el';
        el.focus();
        return document.activeElement === el ? 'ok' : 'focus-miss';
      })()`)
      if (r === 'ok') {
        focused = true
        break
      }
    } catch {
      /* 换下一个 */
    }
  }
  if (!focused) throw new Error('评论失败：没找到可聚焦的评论输入框（选择器未验证），未做任何写操作')
  await cdp.connect(page)
  await cdp.send('Input.insertText', { text: t })
  await sleep(600)
  // 点发送
  const sel = await clickFirstMatch(cdp, page, SELECTORS.commentSubmit, '发送评论')
  return { ok: true, unverified: true, id: nid, text: t.slice(0, 120), selector: sel, note: 'CDP 评论已提交；是否成功未验证，请刷新评论列表人工确认' }
}
