// client.js
/**
 * douyin-tide 的客户端半边：左侧栏入口 + 「抖音潮」面板（7 个标签页）。
 * ============================================================================
 * 数据全部走宿主路由 /__dy/*，面板自己不碰 cookie、不发浏览器请求。
 * 只用 React.createElement，不引第三方库、无外部资源、内联图标。
 * 版式参考（不抄代码）：顶部快捷开关、侧栏图标 + 大面板、XP/等级、风控横幅、深浅色跟主题。
 * 错误语义：getJson/postJson 只在 HTTP 非 2xx 或 ok===false&&error 时抛错；
 * 正常返回的 {ok:true,error:undefined} 不误判为失败；空响应/网络失败都有兜底展示。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'douyin-tide',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'douyin-tide'

    // 外链/封面白名单：只允许 https 且 host 为 douyin.com 或其子域；
    // 图片另允许抖音官方图床（douyinpic / zjcdn / byteimg / douyinstatic）。拒绝 data:/javascript:/任意外域。
    const safeUrl = (raw, allowImageHost = false) => {
      try {
        const u = new URL(String(raw ?? '').trim())
        if (u.protocol !== 'https:') return ''
        const host = u.hostname.toLowerCase()
        const parts = host.split('.')
        const tld = parts[parts.length - 1] || ''
        const base = parts[parts.length - 2] || ''
        const isSite =
          host === 'douyin.com' || host.endsWith('.douyin.com') || (tld === 'com' && base === 'douyin')
        const isImg =
          (tld === 'com' && (base === 'douyinpic' || base === 'zjcdn' || base === 'byteimg' || base === 'douyinstatic')) ||
          (tld === 'net' && base === 'douyinpic') ||
          (tld === 'com' && base === 'pstatp' && false)
        if (isSite || (allowImageHost && isImg)) return u.href
      } catch {
        /* 非法 URL */
      }
      return ''
    }
    const safeId = (id) => {
      const s = String(id ?? '').trim()
      return /^[A-Za-z0-9_-]{1,80}$/.test(s) ? s : ''
    }
    const workHref = (id) => {
      // 抖音作品 id 为纯数字（aweme_id）；收紧到 /^\d+$/，即便 safeId 放行字母也不放行外链
      const s = String(id ?? '').trim()
      return /^\d{1,32}$/.test(s) ? `https://www.douyin.com/video/${encodeURIComponent(s)}` : ''
    }

    const TABS = [
      { key: 'history', label: '历史' },
      { key: 'memory', label: '记忆' },
      { key: 'diary', label: '日记' },
      { key: 'discover', label: '发现' },
      { key: 'feed', label: '作品流' },
      { key: 'publish', label: '发布' },
      { key: 'settings', label: '设置' },
    ]

    const CSS = `
.dyt {
  --dyt-text: var(--dsw-alias-label-primary, var(--dsh-text-primary, #1f2328));
  --dyt-sub: var(--dsw-alias-label-secondary, var(--dsh-text-secondary, #6b7280));
  --dyt-faint: var(--dsw-alias-label-tertiary, #9aa1ab);
  --dyt-border: var(--dsw-alias-border-primary, var(--dsh-border-color, #e5e7eb));
  --dyt-card: var(--dsw-alias-bg-layer-1, var(--dsh-bg-elevated, #ffffff));
  --dyt-soft: var(--dsw-alias-bg-layer-2, var(--dsh-bg-muted, #f3f4f6));
  --dyt-accent: #fe2c55;
  --dyt-accent2: #25f4ee;
  --dyt-ok: var(--dsw-alias-success, #15803d);
  --dyt-bad: var(--dsw-alias-danger, #b42318);
  --dyt-warn: var(--dsw-alias-warning, #b45309);
  --dyt-switch-off: rgba(148, 163, 184, 0.55);
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  box-sizing: border-box;
  padding: 18px 20px 28px;
  color: var(--dyt-text);
  font-size: 13px;
  line-height: 1.5;
}
.dyt * { box-sizing: border-box; }
.dyt-inner { max-width: 1240px; margin: 0 auto; min-width: 0; }
.dyt-hero {
  display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
  padding: 14px 16px; border: 1px solid var(--dyt-border); border-radius: 14px;
  background: var(--dyt-card);
}
.dyt-ava {
  width: 56px; height: 56px; border-radius: 14px; flex: none;
  display: flex; align-items: center; justify-content: center;
  background: linear-gradient(135deg, #25f4ee, #fe2c55);
  color: #fff; font-size: 24px; font-weight: 800;
  box-shadow: 0 4px 12px rgba(254, 44, 85, 0.25);
}
.dyt-name { margin: 0 0 4px; font-size: 16px; font-weight: 700; }
.dyt-lv { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--dyt-sub); flex-wrap: wrap; }
.dyt-track { width: 110px; height: 6px; border-radius: 99px; overflow: hidden; background: var(--dyt-soft); }
.dyt-track > i { display: block; height: 100%; background: linear-gradient(90deg, #25f4ee, #fe2c55); }
.dyt-meta { flex: none; color: var(--dyt-faint); font-size: 11px; text-align: right; }
.dyt-risk {
  margin-top: 12px; padding: 10px 14px; border-radius: 12px;
  border: 1px solid var(--dyt-warn); background: var(--dyt-soft);
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  color: var(--dyt-warn); font-size: 12px;
}
.dyt-risk.on { border-color: var(--dyt-bad); color: var(--dyt-bad); }
.dyt-quick {
  margin-top: 12px; padding: 12px 14px; border: 1px solid var(--dyt-border);
  border-radius: 14px; background: var(--dyt-card);
  display: flex; flex-direction: column; gap: 10px;
}
.dyt-quick-row { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
.dyt-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dyt-sub); }
.dyt-switch button {
  width: 34px; height: 19px; border-radius: 99px; border: 0; cursor: pointer;
  background: var(--dyt-switch-off); position: relative; transition: background 0.15s;
  font-size: 0;
}
.dyt-switch button::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 15px; height: 15px;
  border-radius: 50%; background: #fff; transition: left 0.15s;
}
.dyt-switch button.on { background: var(--dyt-accent); }
.dyt-switch button.on::after { left: 17px; }
.dyt-switch button:disabled { opacity: 0.5; cursor: not-allowed; }
.dyt-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-top: 12px; }
.dyt-card {
  border: 1px solid var(--dyt-border); border-radius: 12px; background: var(--dyt-card);
  padding: 12px 14px; min-width: 0; overflow: hidden;
}
.dyt-card h4 { margin: 0 0 6px; font-size: 13px; word-break: break-word; }
.dyt-sub2 { color: var(--dyt-sub); font-size: 11.5px; }
.dyt-faint2 { color: var(--dyt-faint); font-size: 11px; }
.dyt-bad { color: var(--dyt-bad); word-break: break-word; }
.dyt-okc { color: var(--dyt-ok); }
.dyt-warnc { color: var(--dyt-warn); }
.dyt-cover { width: 100%; height: 110px; object-fit: cover; border-radius: 8px; margin-bottom: 8px; background: var(--dyt-soft); display: block; }
.dyt-badge {
  display: inline-block; font-size: 10px; padding: 1px 7px; border-radius: 99px;
  border: 1px solid var(--dyt-border); color: var(--dyt-sub); margin-right: 4px;
}
.dyt-badge.on { background: var(--dyt-accent); border-color: var(--dyt-accent); color: #fff; }
.dyt-badge.ok { border-color: var(--dyt-ok); color: var(--dyt-ok); }
.dyt-badge.warn { border-color: var(--dyt-warn); color: var(--dyt-warn); }
.dyt-badge.bad { border-color: var(--dyt-bad); color: var(--dyt-bad); }
.dyt-tabs { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 14px; }
.dyt-tabs button {
  border: 1px solid var(--dyt-border); background: var(--dyt-card); color: var(--dyt-sub);
  padding: 6px 16px; border-radius: 10px 10px 0 0; cursor: pointer; font-size: 13px; font-family: inherit;
}
.dyt-tabs button.on { background: var(--dyt-accent); border-color: var(--dyt-accent); color: #fff; font-weight: 600; }
.dyt-body { border: 1px solid var(--dyt-border); border-radius: 0 14px 14px 14px; background: var(--dyt-card); padding: 16px; min-height: 260px; }
.dyt-stat-row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.dyt-stat { flex: 1 1 90px; border: 1px solid var(--dyt-border); border-radius: 10px; padding: 10px 12px; background: var(--dyt-soft); min-width: 0; }
.dyt-stat b { display: block; font-size: 18px; }
.dyt-stat span { font-size: 11px; color: var(--dyt-sub); }
.dyt-bars { display: flex; align-items: flex-end; gap: 6px; height: 70px; margin: 10px 0; }
.dyt-bars > div { flex: 1; background: linear-gradient(180deg, #25f4ee, #fe2c55); border-radius: 4px 4px 0 0; min-height: 2px; position: relative; }
.dyt-bars span { position: absolute; bottom: -18px; left: 0; right: 0; text-align: center; font-size: 9px; color: var(--dyt-faint); }
.dyt-btn {
  border: 1px solid var(--dyt-border); background: var(--dyt-card); color: var(--dyt-text);
  padding: 6px 14px; border-radius: 9px; cursor: pointer; font-size: 12.5px; font-family: inherit;
}
.dyt-btn.primary { background: var(--dyt-accent); border-color: var(--dyt-accent); color: #fff; font-weight: 600; }
.dyt-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dyt-input, .dyt-area, .dyt-select {
  width: 100%; border: 1px solid var(--dyt-border); border-radius: 9px; padding: 7px 10px;
  font-size: 12.5px; font-family: inherit; background: var(--dyt-card); color: var(--dyt-text);
}
.dyt-area { min-height: 84px; resize: vertical; }
.dyt-field { margin-bottom: 10px; }
.dyt-field label { display: block; font-size: 11.5px; color: var(--dyt-sub); margin-bottom: 4px; }
.dyt-row2 { display: flex; gap: 10px; flex-wrap: wrap; }
.dyt-row2 > * { flex: 1 1 200px; min-width: 0; }
.dyt-empty { color: var(--dyt-faint); font-size: 12.5px; padding: 18px 0; text-align: center; }
.dyt-toast { position: fixed; right: 20px; bottom: 24px; padding: 10px 16px; border-radius: 10px; font-size: 12.5px; z-index: 50; max-width: 420px; word-break: break-word; box-shadow: 0 6px 18px rgba(0,0,0,0.18); }
.dyt-toast.ok { background: var(--dyt-ok); color: #fff; }
.dyt-toast.bad { background: var(--dyt-bad); color: #fff; }
.dyt-pre { background: var(--dyt-soft); border-radius: 8px; padding: 10px; font-size: 11px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, Menlo, Consolas, monospace; max-height: 320px; overflow-y: auto; }
.dyt-ring { width: 74px; height: 74px; }
.dyt-qr { max-width: 220px; max-height: 220px; border-radius: 10px; border: 1px solid var(--dyt-border); background: #fff; display: block; }
.dyt-divider { border: 0; border-top: 1px solid var(--dyt-border); margin: 14px 0; }
`

    // ── 数据访问 ────────────────────────────────────────────
    async function getJson(path) {
      const r = await fetch(path)
      let j = null
      try {
        j = await r.json()
      } catch {
        j = null
      }
      if (!r.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      if (j === null) throw new Error('空响应或非 JSON')
      // 正常的 {ok:true,error:'...'} 不当请求失败（error 可能只是提示字段）
      if (j.ok === false && j.error) throw new Error(String(j.error))
      return j
    }

    async function postJson(path, body) {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('返回不是合法 JSON')
      if (j.ok === false && j.error) throw new Error(String(j.error))
      return j
    }

    // ── 小控件 ──────────────────────────────────────────────
    function Switch({ label, on, disabled, onToggle, title }) {
      return h('span', { className: 'dyt-switch', title: title || '' },
        h('button', { type: 'button', className: on ? 'on' : '', disabled: !!disabled, onClick: onToggle }, on ? '开' : '关'),
        label,
      )
    }

    function SetNum({ label, value, min, max, hint, disabled, onSave }) {
      const [txt, setTxt] = React.useState(String(value ?? ''))
      React.useEffect(() => {
        setTxt(String(value ?? ''))
      }, [value])
      const commit = async () => {
        if (disabled) return
        const raw = txt.trim()
        if (raw === '') {
          setTxt(String(value ?? ''))
          return
        }
        let n = Math.floor(Number(raw))
        if (!Number.isFinite(n)) {
          setTxt(String(value ?? ''))
          return
        }
        if (Number.isFinite(min)) n = Math.max(min, n)
        if (Number.isFinite(max)) n = Math.min(max, n)
        try {
          await onSave(n)
        } catch {
          setTxt(String(value ?? ''))
        }
      }
      return h('label', { className: 'dyt-field' },
        h('span', { className: 'dyt-sub2' }, `${label}（${min ?? '?'}..${max ?? '?'}${hint ? '，' + hint : ''}）`),
        h('input', {
          className: 'dyt-input',
          value: txt,
          disabled: !!disabled,
          onChange: (e) => setTxt(e.target.value),
          onBlur: commit,
          onKeyDown: (e) => {
            if (e.key === 'Enter') commit()
          },
        }),
      )
    }

    function Ring({ pct, label }) {
      const r = 30
      const c = 2 * Math.PI * r
      const v = Math.max(0, Math.min(100, Number(pct) || 0))
      return h('svg', { className: 'dyt-ring', viewBox: '0 0 74 74' },
        h('circle', { cx: 37, cy: 37, r, fill: 'none', stroke: 'var(--dyt-soft)', strokeWidth: 7 }),
        h('circle', {
          cx: 37, cy: 37, r, fill: 'none',
          stroke: 'var(--dyt-accent)', strokeWidth: 7,
          strokeDasharray: `${(c * v) / 100} ${c}`,
          strokeLinecap: 'round', transform: 'rotate(-90 37 37)',
        }),
        h('text', { x: 37, y: 35, textAnchor: 'middle', fontSize: 12, fill: 'var(--dyt-text)' }, String(label ?? '')),
        h('text', { x: 37, y: 48, textAnchor: 'middle', fontSize: 8, fill: 'var(--dyt-faint)' }, 'XP 进度'),
      )
    }

    // ── 标签页 ──────────────────────────────────────────────

    function HistoryTab({ pond }) {
      const [kw, setKw] = React.useState('')
      const [day, setDay] = React.useState('')
      const items = (pond?.items ?? []).filter((it) => {
        if (kw && !(String(it.keyword ?? '').includes(kw) || String(it.title ?? '').includes(kw))) return false
        if (day && it.date !== day) return false
        return true
      })
      const stats = pond?.stats ?? {}
      const days = new Set((pond?.items ?? []).map((e) => e.date).filter(Boolean))
      const maxWeek = Math.max(1, ...(stats.week ?? []).map((w) => w.n))
      return h('div', null,
        h('div', { className: 'dyt-stat-row' },
          h('div', { className: 'dyt-stat' }, h('b', null, String(stats.items ?? 0)), h('span', null, '累计作品')),
          h('div', { className: 'dyt-stat' }, h('b', null, String(stats.picked ?? 0)), h('span', null, '挑中')),
          h('div', { className: 'dyt-stat' }, h('b', null, String(stats.posts ?? 0)), h('span', null, '真实发布')),
          h('div', { className: 'dyt-stat' }, h('b', null, String(stats.dryPosts ?? 0)), h('span', null, '干跑记录')),
          h('div', { className: 'dyt-stat' }, h('b', null, String(days.size)), h('span', null, '活跃天数')),
        ),
        h('div', { className: 'dyt-stat-row' },
          h('div', { style: { flex: '1 1 260px', minWidth: 0 } },
            h('div', { className: 'dyt-sub2' }, '近 7 天巡检量'),
            h('div', { className: 'dyt-bars' },
              (stats.week ?? []).map((w) =>
                h('div', { key: w.date, style: { height: `${Math.max(3, (w.n / maxWeek) * 100)}%` } },
                  h('span', null, w.date.slice(5)),
                ),
              ),
            ),
          ),
          h('div', { style: { flex: 'none' } },
            Ring({ pct: stats.step ? ((stats.xpIn ?? 0) / stats.step) * 100 : 0, label: `Lv.${stats.level ?? 1}` }),
          ),
        ),
        h('div', { className: 'dyt-row2' },
          h('div', { className: 'dyt-field' },
            h('input', { className: 'dyt-input', placeholder: '按关键词/标题过滤…', value: kw, onChange: (e) => setKw(e.target.value) }),
          ),
          h('div', { className: 'dyt-field' },
            h('input', { className: 'dyt-input', placeholder: '按天过滤 YYYY-MM-DD', value: day, onChange: (e) => setDay(e.target.value) }),
          ),
        ),
        items.length === 0
          ? h('div', { className: 'dyt-empty' }, pond?.items?.length ? '没有匹配的历史记录' : '还没有巡检历史：先在「设置」开巡检或到「发现」搜一搜')
          : h('div', { className: 'dyt-cards' },
              items.map((it) =>
                h('div', { key: (it.id || '') + it.at, className: 'dyt-card' },
                  safeUrl(it.cover, true)
                    ? h('img', { className: 'dyt-cover', src: safeUrl(it.cover, true), alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: (e) => { e.target.style.display = 'none' } })
                    : null,
                  h('h4', null, it.title || '(无标题)'),
                  h('div', { className: 'dyt-sub2' },
                    `${it.author || '未知作者'} · 赞 ${it.likes ?? 0}${it.keyword ? ' · ' + it.keyword : ''}`),
                  h('div', { style: { marginTop: 6 } },
                    it.picked ? h('span', { className: 'dyt-badge on' }, '挑中') : h('span', { className: 'dyt-badge' }, '浏览'),
                    it.liked ? h('span', { className: 'dyt-badge ok' }, '已赞') : null,
                    it.faved ? h('span', { className: 'dyt-badge ok' }, '已藏') : null,
                    it.commented ? h('span', { className: 'dyt-badge ok' }, '已评') : null,
                  ),
                  it.valueNote ? h('div', { className: 'dyt-faint2', style: { marginTop: 6 } }, it.valueNote) : null,
                  h('div', { className: 'dyt-faint2', style: { marginTop: 6 } }, `${it.date} ${String(it.at ?? '').slice(11, 16)}`),
                  safeUrl(it.url)
                    ? h('div', { style: { marginTop: 6 } },
                        h('a', { href: safeUrl(it.url), target: '_blank', rel: 'noreferrer noopener', className: 'dyt-sub2' }, '打开原文 ↗'))
                    : null,
                ),
              ),
            ),
      )
    }

    function MemoryTab({ pond }) {
      const items = pond?.memory ?? []
      return items.length === 0
        ? h('div', { className: 'dyt-empty' }, '还没有记忆：巡检挑中作品后会自动记到这里')
        : h('div', { className: 'dyt-cards' },
            items.map((m, i) =>
              h('div', { key: (m.at || '') + i, className: 'dyt-card' },
                h('div', { style: { marginBottom: 6 } },
                  h('span', { className: 'dyt-badge' }, m.type || 'note'),
                ),
                h('div', { style: { wordBreak: 'break-word' } }, m.text || '(空)'),
                h('div', { className: 'dyt-faint2', style: { marginTop: 6 } }, String(m.at ?? '').slice(0, 19).replace('T', ' ')),
              ),
            ),
          )
    }

    function DiaryTab({ pond }) {
      const [month, setMonth] = React.useState('')
      const [archive, setArchive] = React.useState(null)
      const [err, setErr] = React.useState('')
      const load = async (m) => {
        setErr('')
        try {
          const r = await getJson('/__dy/diary/archive?month=' + encodeURIComponent(m))
          setArchive(r)
        } catch (e) {
          setErr(String(e?.message ?? e))
        }
      }
      const diary = pond?.diary ?? {}
      return h('div', null,
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, `今日日记（${diary.date ?? ''}）`),
          diary.exists
            ? h('div', { className: 'dyt-pre' }, diary.text || '(空)')
            : h('div', { className: 'dyt-empty' }, '今天还没有日记：跑一轮巡检就会生成'),
        ),
        h('div', { className: 'dyt-card' },
          h('h4', null, '月度归档'),
          h('div', { style: { margin: '8px 0' } },
            (diary.months ?? []).length === 0
              ? h('span', { className: 'dyt-faint2' }, '还没有归档')
              : (diary.months ?? []).map((m) =>
                  h('button', {
                    key: m, className: 'dyt-btn', style: { marginRight: 6, marginBottom: 6 },
                    onClick: () => { setMonth(m); load(m) },
                  }, m),
                ),
          ),
          err ? h('div', { className: 'dyt-bad' }, err) : null,
          archive
            ? h('div', null,
                h('div', { className: 'dyt-faint2', style: { marginBottom: 6 } },
                  `${archive.month ?? ''}${archive.exists ? '' : '（无归档）'}`),
                h('div', { className: 'dyt-pre' }, archive.content || '(空)'),
              )
            : null,
        ),
      )
    }

    function DiscoverTab({ toast }) {
      const [q, setQ] = React.useState('')
      const [items, setItems] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const doSearch = async () => {
        const kw = q.trim()
        if (!kw) return
        setBusy(true)
        setErr('')
        try {
          const r = await getJson('/__dy/search?q=' + encodeURIComponent(kw) + '&n=12')
          setItems(r.items ?? [])
        } catch (e) {
          setErr(String(e?.message ?? e))
          setItems([])
        } finally {
          setBusy(false)
        }
      }
      return h('div', null,
        h('div', { className: 'dyt-row2' },
          h('div', { className: 'dyt-field', style: { flex: 3 } },
            h('input', {
              className: 'dyt-input', placeholder: '搜作品/用户关键词（只读接口已真机验证，失败如实报错）',
              value: q, onChange: (e) => setQ(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') doSearch() },
            }),
          ),
          h('div', { className: 'dyt-field', style: { flex: 'none' } },
            h('button', { className: 'dyt-btn primary', disabled: busy, onClick: doSearch }, busy ? '搜索中…' : '搜索'),
          ),
        ),
        err ? h('div', { className: 'dyt-bad', style: { marginBottom: 10 } }, err) : null,
        items === null
          ? h('div', { className: 'dyt-empty' }, '输入关键词搜一搜；只读接口 2026-12-20 登录态真机验证，返回 0 条/报错都如实显示')
          : items.length === 0
            ? h('div', { className: 'dyt-empty' }, '没有结果（接口未验证：可能被风控/签名失败/结构变化）')
            : h('div', { className: 'dyt-cards' },
                items.map((it) =>
                  h('div', { key: it.id || Math.random(), className: 'dyt-card' },
                    safeUrl(it.cover, true)
                      ? h('img', { className: 'dyt-cover', src: safeUrl(it.cover, true), alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: (e) => { e.target.style.display = 'none' } })
                      : null,
                    h('h4', null, it.title || '(无标题)'),
                    h('div', { className: 'dyt-sub2' }, `${it.author || '未知作者'} · 赞 ${it.likes ?? 0}`),
                    h('div', { className: 'dyt-faint2', style: { marginTop: 4 } }, it.id ? 'id: ' + it.id : ''),
                    workHref(it.id)
                      ? h('div', { style: { marginTop: 6 } },
                          h('a', { href: workHref(it.id), target: '_blank', rel: 'noreferrer noopener', className: 'dyt-sub2' }, '打开作品 ↗'))
                      : null,
                  ),
                ),
              ),
        h('div', { className: 'dyt-faint2', style: { marginTop: 10 } },
          '提示：搜索结果依赖专用浏览器通道（CDP 页内 fetch）；通道未启动时会明确报错，不会静默'),
        toast ? null : null,
      )
    }

    function FeedTab({ toast }) {
      const [id, setId] = React.useState('')
      const [detail, setDetail] = React.useState(null)
      const [comments, setComments] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const load = async () => {
        const wid = safeId(id)
        if (!wid) {
          setErr('作品 id 不合法（只允许字母数字_-，从 dy_search / 搜索结果里拿）')
          return
        }
        setBusy(true)
        setErr('')
        try {
          const d = await getJson('/__dy/video?id=' + encodeURIComponent(wid))
          setDetail(d.note ?? null)
        } catch (e) {
          setErr(String(e?.message ?? e))
          setDetail(null)
        }
        try {
          const c = await getJson('/__dy/comments?id=' + encodeURIComponent(wid) + '&n=20')
          setComments(c.items ?? [])
        } catch (e) {
          setComments([])
          if (!err) setErr((p) => p || '评论读取失败：' + String(e?.message ?? e))
        } finally {
          setBusy(false)
        }
      }
      return h('div', null,
        h('div', { className: 'dyt-row2' },
          h('div', { className: 'dyt-field', style: { flex: 3 } },
            h('input', {
              className: 'dyt-input', placeholder: '作品 id（发现流/详情只读接口已真机验证，失败如实报错）',
              value: id, onChange: (e) => setId(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') load() },
            }),
          ),
          h('div', { className: 'dyt-field', style: { flex: 'none' } },
            h('button', { className: 'dyt-btn primary', disabled: busy, onClick: load }, busy ? '读取中…' : '读详情/评论'),
          ),
        ),
        err ? h('div', { className: 'dyt-bad', style: { marginBottom: 10 } }, err) : null,
        detail
          ? h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
              safeUrl(detail.cover, true)
                ? h('img', { className: 'dyt-cover', src: safeUrl(detail.cover, true), alt: '', referrerPolicy: 'no-referrer', onError: (e) => { e.target.style.display = 'none' } })
                : null,
              h('h4', null, detail.title || '(无标题)'),
              h('div', { className: 'dyt-sub2' },
                `${detail.author || '未知作者'} · 赞 ${detail.likes ?? 0} · 评 ${detail.comments ?? 0} · 藏 ${detail.collects ?? 0} · 转 ${detail.shares ?? 0}`),
              h('div', { className: 'dyt-faint2', style: { marginTop: 4 } }, detail.at ? '发布于 ' + String(detail.at).slice(0, 19).replace('T', ' ') : ''),
            )
          : h('div', { className: 'dyt-empty' }, '输入作品 id 读详情；抖音推荐流（feed）接口最不稳定，失败会如实报错，不编造数据'),
        comments !== null
          ? h('div', { className: 'dyt-card' },
              h('h4', null, '评论'),
              comments.length === 0
                ? h('div', { className: 'dyt-faint2' }, '（0 条或读取失败，接口未验证）')
                : comments.map((c, i) =>
                    h('div', { key: c.id || i, style: { borderBottom: '1px solid var(--dyt-border)', padding: '8px 0' } },
                      h('div', { className: 'dyt-sub2' }, `${c.user || '未知用户'} · 赞 ${c.likes ?? 0}${c.ip ? ' · ' + c.ip : ''}`),
                      h('div', { style: { wordBreak: 'break-word' } }, c.text || '(空)'),
                    ),
                  ),
            )
          : null,
      )
    }

    function PublishTab({ pond, reload, toast }) {
      const cfg = pond?.config ?? {}
      // 图文表单
      const [imgTitle, setImgTitle] = React.useState('')
      const [imgBody, setImgBody] = React.useState('')
      const [imgPaths, setImgPaths] = React.useState('')
      const [imgDry, setImgDry] = React.useState(true)
      const [imgConfirm, setImgConfirm] = React.useState(false)
      const [imgBusy, setImgBusy] = React.useState(false)
      // 视频表单
      const [vidTitle, setVidTitle] = React.useState('')
      const [vidBody, setVidBody] = React.useState('')
      const [vidPath, setVidPath] = React.useState('')
      const [vidDry, setVidDry] = React.useState(true)
      const [vidConfirm, setVidConfirm] = React.useState(false)
      const [vidBusy, setVidBusy] = React.useState(false)

      const posts = pond?.posts ?? []
      const notImpl = pond?.notImplemented ?? {}

      const submitImage = async () => {
        setImgBusy(true)
        try {
          const images = imgPaths.split(/\n/).map((s) => s.trim()).filter(Boolean)
          const r = await postJson('/__dy/publish', {
            title: imgTitle, body: imgBody, images,
            dry: imgDry, confirm: imgConfirm,
          })
          toast('ok', r.note || (r.dry ? '干跑完成：本地校验通过' : '已提交（审核中，verified:false）'))
          reload()
        } catch (e) {
          toast('bad', String(e?.message ?? e))
        } finally {
          setImgBusy(false)
        }
      }
      const submitVideo = async () => {
        setVidBusy(true)
        try {
          const r = await postJson('/__dy/publish/video', {
            title: vidTitle, body: vidBody, video: vidPath.trim(),
            dry: vidDry, confirm: vidConfirm,
          })
          toast('ok', r.note || (r.dry ? '干跑完成：本地校验通过' : '已提交（审核中，verified:false）'))
          reload()
        } catch (e) {
          toast('bad', String(e?.message ?? e))
        } finally {
          setVidBusy(false)
        }
      }

      const postRow = (p, i) =>
        h('div', { key: p.id || i, style: { borderBottom: '1px solid var(--dyt-border)', padding: '8px 0' } },
          h('span', { className: p.dry ? 'dyt-badge' : p.ok ? 'dyt-badge ok' : 'dyt-badge bad' }, p.dry ? '干跑' : p.ok ? '已提交' : '失败'),
          h('span', { className: 'dyt-badge' }, p.kind === 'video' ? '视频' : '图文'),
          h('span', { className: 'dyt-sub2' }, ` 《${p.title || '(无标题)'}》`),
          p.error ? h('div', { className: 'dyt-bad', style: { marginTop: 4 } }, p.error) : null,
          h('div', { className: 'dyt-faint2', style: { marginTop: 4 } },
            `${p.date} ${String(p.at ?? '').slice(11, 16)}${p.verified ? '' : ' · verified:false（审核中≠公开可见）'}${p.note ? ' · ' + p.note : ''}`),
        )

      return h('div', null,
        h('div', { className: 'dyt-sub2', style: { marginBottom: 10 } },
          `写闸门：${cfg.allowWrites === true ? '已打开' : '关闭（真实写会被拒绝）'} · 发布默认干跑：${cfg.dryRunDefault !== false ? '是' : '否'} · 今日真实发布额度见设置`),
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '发图文作品（1–35 张图，页面注明不支持 gif；标题 ≤30 字可空）'),
          h('div', { className: 'dyt-field' },
            h('label', null, '标题（≤30 字，超长报错不截断；可空）'),
            h('input', { className: 'dyt-input', value: imgTitle, onChange: (e) => setImgTitle(e.target.value) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '正文（页面上限未实测；保守 1000 字，超限报错）'),
            h('textarea', { className: 'dyt-area', value: imgBody, onChange: (e) => setImgBody(e.target.value) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '本地图片路径（每行一个，1–35 张，不支持 gif；须在 dataDir 或 imageRoots 白名单内）'),
            h('textarea', { className: 'dyt-area', value: imgPaths, onChange: (e) => setImgPaths(e.target.value), placeholder: 'C:\\path\\to\\1.jpg\nC:\\path\\to\\2.jpg' }),
          ),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '干跑（默认开）', on: imgDry, onToggle: () => setImgDry(!imgDry) }),
            Switch({ label: '我确认发布', on: imgConfirm, onToggle: () => setImgConfirm(!imgConfirm) }),
            h('button', { className: 'dyt-btn primary', disabled: imgBusy, onClick: submitImage }, imgBusy ? '提交中…' : '提交图文'),
          ),
          h('div', { className: 'dyt-faint2', style: { marginTop: 8 } },
            '真实发布需：干跑关 + 我确认勾选 + 面板「写闸门」打开；2026-12-20 只读 DOM 校准了上传入口（图片 input 按 accept 选），真实上传/编辑器/发布键仍未真机确认（unverified）；成功判定保守 verified:false（/content/manage 只是审核中），失败会带错误码与诊断'),
        ),
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '发视频作品（1 个视频；标题 ≤30 字可空）'),
          h('div', { className: 'dyt-field' },
            h('label', null, '标题（≤30 字，超长报错不截断；可空）'),
            h('input', { className: 'dyt-input', value: vidTitle, onChange: (e) => setVidTitle(e.target.value) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '正文（同图文约束）'),
            h('textarea', { className: 'dyt-area', value: vidBody, onChange: (e) => setVidBody(e.target.value) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '本地视频路径（1 个；须在 dataDir 或 videoRoots 白名单内；容器支持 MP4/MOV/AVI/WebM/MKV/FLV）'),
            h('input', { className: 'dyt-input', value: vidPath, onChange: (e) => setVidPath(e.target.value) }),
          ),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '干跑（默认开）', on: vidDry, onToggle: () => setVidDry(!vidDry) }),
            Switch({ label: '我确认发布', on: vidConfirm, onToggle: () => setVidConfirm(!vidConfirm) }),
            h('button', { className: 'dyt-btn primary', disabled: vidBusy, onClick: submitVideo }, vidBusy ? '提交中…' : '提交视频'),
          ),
          h('div', { className: 'dyt-warnc', style: { marginTop: 8 } },
            `未接入（如实注明）：${notImpl.coverUpload || '视频封面后置'}；上传入口已 2026-12-20 只读 DOM 校准（video input accept），真实上传/编辑器/发布键仍未真机确认（unverified）；上传后等编辑器最长 120 秒，超时会明确报错（带 code+诊断）`),
        ),
        h('div', { className: 'dyt-card' },
          h('h4', null, '发布记录（成功/失败/干跑都记）'),
          posts.length === 0
            ? h('div', { className: 'dyt-empty' }, '还没有发布记录')
            : posts.map(postRow),
        ),
      )
    }

    function SettingsTab({ pond, reload, toast }) {
      const cfg = pond?.config ?? {}
      const model = pond?.modelStatus ?? {}
      const [loginBusy, setLoginBusy] = React.useState(false)
      const [loginOut, setLoginOut] = React.useState('')
      const [loginQr, setLoginQr] = React.useState(null)
      const [loginHint, setLoginHint] = React.useState('')
      const [loginPage, setLoginPage] = React.useState('creator')
      const [apiKey, setApiKey] = React.useState('')
      const [runlog, setRunlog] = React.useState(null)
      const [ledOpen, setLedOpen] = React.useState(false)
      const loginTimerRef = React.useRef(null)
      const loginPollCountRef = React.useRef(0)
      const loginPollingRef = React.useRef(false)
      const loginFailRef = React.useRef(0)
      const loginAliveRef = React.useRef(true)

      const save = async (patch, msg) => {
        try {
          await postJson('/__dy/settings', patch)
          if (msg) toast('ok', msg)
          reload()
        } catch (e) {
          toast('bad', String(e?.message ?? e))
        }
      }

      const stopLoginTimer = React.useCallback(() => {
        if (loginTimerRef.current) {
          clearInterval(loginTimerRef.current)
          loginTimerRef.current = null
        }
      }, [])
      React.useEffect(() => {
        loginAliveRef.current = true
        return () => {
          loginAliveRef.current = false
          stopLoginTimer()
        }
      }, [stopLoginTimer])

      // 面板内扫码登录：专用 Edge 出码 → 面板显示二维码 → 每 2 秒轮询登录态 → 每 20 次自动刷新二维码
      const startQr = async () => {
        if (loginBusy) return
        stopLoginTimer()
        loginPollCountRef.current = 0
        loginFailRef.current = 0
        setLoginBusy(true)
        setLoginQr(null)
        setLoginHint('')
        setLoginOut('正在用专用 Edge 打开登录页并截取二维码…')
        try {
          const j = await postJson('/__dy/login/start', { page: loginPage })
          if (!loginAliveRef.current) return
          if (!j || j.ok === false || !j.qr) throw new Error((j && j.error) ? String(j.error) : '返回缺少二维码')
          setLoginQr({ qr: j.qr, qrHash: j.qrHash || '' })
          if (j.hint) setLoginHint(String(j.hint))
          setLoginOut((j.reused ? '二维码已刷新（复用登录页）… ' : '等待扫码… ') + '打开抖音 App → 扫一扫，请扫面板里的二维码（约 40 秒自动刷新一张）')
          loginTimerRef.current = setInterval(async () => {
            if (!loginAliveRef.current || loginPollingRef.current) return
            loginPollCountRef.current += 1
            if (loginPollCountRef.current > 90) {
              stopLoginTimer()
              setLoginQr(null)
              setLoginOut('二维码等待超时（约 3 分钟），请重新点「扫码登录」')
              return
            }
            loginPollingRef.current = true
            try {
              const p = await postJson('/__dy/login/poll', {}, 12000)
              if (!loginAliveRef.current) return
              const st = String((p && p.state) || '')
              if (st === 'ok' || (p && p.login)) {
                loginFailRef.current = 0
                stopLoginTimer()
                setLoginQr(null)
                setLoginHint('')
                setLoginOut('扫码登录成功（已检测到 sessionid；登录页窗口可能仍开着，可手动关掉）')
                if (toast) toast('ok', '扫码登录成功')
                try { if (reload) await reload() } catch { /* 刷新失败不影响成功提示 */ }
              } else if (st === 'waiting') {
                loginFailRef.current = 0
                setLoginHint((p && p.hint) ? String(p.hint) : '')
                setLoginOut('等待扫码… 打开抖音 App → 扫一扫，请扫面板里的二维码（约 40 秒自动刷新一张）')
                if (loginPollCountRef.current % 20 === 0) {
                  try {
                    const q = await postJson('/__dy/login/start', { page: loginPage })
                    if (loginAliveRef.current && q && q.ok !== false && q.qr) {
                      setLoginQr((prev) => (prev && prev.qrHash === (q.qrHash || '') ? prev : { qr: q.qr, qrHash: q.qrHash || '' }))
                      if (q.hint) setLoginHint(String(q.hint))
                    }
                  } catch { /* 刷新失败保留旧二维码，下一轮继续 */ }
                }
              } else if (st === 'need_open') {
                loginFailRef.current = 0
                stopLoginTimer()
                setLoginQr(null)
                setLoginHint('')
                setLoginOut('请重新出码：' + String((p && p.error) || '登录页或二维码不在了'))
              } else {
                setLoginOut((p && p.error) ? String(p.error) : '等待扫码…')
              }
            } catch (e) {
              if (!loginAliveRef.current) return
              loginFailRef.current += 1
              if (loginFailRef.current >= 3) {
                stopLoginTimer()
                setLoginOut('轮询连续失败，已停止：' + String(e?.message ?? e) + '（可重新点「扫码登录」）')
              } else {
                setLoginOut('网络抖动，继续等待…（' + loginFailRef.current + '/3）')
              }
            } finally {
              loginPollingRef.current = false
            }
          }, 2000)
        } catch (e) {
          if (!loginAliveRef.current) return
          setLoginQr(null)
          setLoginOut('出码失败：' + String(e?.message ?? e))
          if (toast) toast('bad', '扫码登录失败：' + String(e?.message ?? e))
        } finally {
          if (loginAliveRef.current) setLoginBusy(false)
        }
      }
      const openLogin = async () => {
        if (loginBusy) return
        setLoginBusy(true)
        setLoginOut('')
        try {
          const r = await postJson('/__dy/login/open', { page: loginPage })
          const msg = (r && r.note) ? String(r.note) : '已打开登录页（专用 Edge 端口 ' + String((r && r.port) || '') + '）。可回面板点「扫码登录」扫面板里的码，或在这个窗口里自行登录。'
          setLoginOut(msg)
          toast(r && r.ok === false ? 'bad' : 'ok', r && r.ok === false ? String(r.error || '打开失败') : msg)
        } catch (e) {
          setLoginOut('打开失败：' + String(e?.message ?? e))
          toast('bad', String(e?.message ?? e))
        } finally {
          if (loginAliveRef.current) setLoginBusy(false)
        }
      }
      const checkLogin = async () => {
        if (loginBusy) return
        setLoginBusy(true)
        setLoginOut('')
        try {
          const r = await postJson('/__dy/login/check', {})
          setLoginOut(r.login ? '已登录（cookie 探针 sessionid 存在；真实用户信息接口未确认）' : ('未登录：' + String(r.reason || r.error || '')))
          if (r.login) {
            stopLoginTimer()
            setLoginQr(null)
            setLoginHint('')
          }
          toast(r.login ? 'ok' : 'bad', r.login ? '已登录' : (r.reason || r.error || '未登录'))
          if (reload) reload()
        } catch (e) {
          setLoginOut('检查失败：' + String(e?.message ?? e))
          toast('bad', String(e?.message ?? e))
        } finally {
          if (loginAliveRef.current) setLoginBusy(false)
        }
      }
      const loadRunlog = async () => {
        try {
          const r = await getJson('/__dy/runlog?n=30')
          setRunlog(r.entries ?? [])
        } catch (e) {
          toast('bad', String(e?.message ?? e))
        }
      }

      const ledger = pond?.ledger ?? []

      return h('div', null,
        // 账号
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '账号（专用 Edge profile：edge-profile/；cookie 探针 sessionid @ douyin.com）'),
          h('div', { className: 'dyt-sub2', style: { marginBottom: 8 } },
            pond?.account?.login ? '已登录' : pond?.account?.unknown ? '登录态未知：' + (pond?.account?.reason || '') : '未登录'),
          h('div', { className: 'dyt-quick-row', style: { marginBottom: 10 } },
            h('span', { className: 'dyt-sub2' }, '登录页'),
            h('span', { className: 'dyt-seg' },
              h('button', { className: loginPage === 'creator' ? 'on' : '', onClick: () => setLoginPage('creator') }, '创作者中心'),
              h('button', { className: loginPage === 'main' ? 'on' : '', onClick: () => setLoginPage('main') }, '主站'),
            ),
            h('button', { className: 'dyt-btn primary', disabled: loginBusy, onClick: startQr }, loginBusy ? '处理中…' : '扫码登录（面板出码）'),
            h('button', { className: 'dyt-btn', disabled: loginBusy, onClick: openLogin }, '打开登录页'),
            h('button', { className: 'dyt-btn', disabled: loginBusy, onClick: checkLogin }, '刷新登录状态'),
          ),
          loginQr && loginQr.qr
            ? h('div', null,
                h('img', { className: 'dyt-qr', src: loginQr.qr, alt: '登录二维码' }),
                h('div', { className: 'dyt-faint2', style: { marginTop: 6 } },
                  '手机抖音扫码确认' + (loginHint ? ' · 页面提示：' + loginHint : '') + '（二维码会自动刷新）'),
              )
            : null,
          loginOut ? h('div', { className: 'dyt-faint2', style: { marginTop: 8 } }, loginOut) : null,
        ),
        // 写闸门
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '写闸门（真实写三重闸：dry:false + confirm:true + allowWrites:true）'),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '写总闸 allowWrites', on: cfg.allowWrites === true, onToggle: () => save({ allowWrites: !(cfg.allowWrites === true) }, cfg.allowWrites ? '写总闸已关闭' : '写总闸已打开（真实写仍需 dry:false + confirm）') }),
            Switch({ label: '发布默认干跑', on: cfg.dryRunDefault !== false, onToggle: () => save({ dryRunDefault: cfg.dryRunDefault === false }) }),
          ),
          h('div', { className: 'dyt-row2', style: { marginTop: 10 } },
            SetNum({ label: '每天真实发布上限（图文+视频合计）', value: cfg.postPerDay, min: 0, max: 50, hint: '0=不限', onSave: (n) => save({ postPerDay: n }) }),
            SetNum({ label: '风控冷却分钟', value: cfg.riskCooldownMinutes, min: 1, max: 1440, onSave: (n) => save({ riskCooldownMinutes: n }) }),
            SetNum({ label: '视频大小上限 MB', value: cfg.videoMaxMb, min: 10, max: 4096, onSave: (n) => save({ videoMaxMb: n }) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '图片白名单目录（imageRoots，逗号/换行分隔；dataDir 始终允许）'),
            h('textarea', { className: 'dyt-area', style: { minHeight: 52 }, value: (cfg.imageRoots ?? []).join('\n'), onChange: () => {} }),
            h('button', { className: 'dyt-btn', style: { marginTop: 6 }, onClick: () => {
              const el = document.querySelector('.dyt-card textarea')
              if (!el) return
              save({ imageRoots: el.value.split(/\n|,/).map((s) => s.trim()).filter(Boolean) }, 'imageRoots 已保存')
            } }, '保存 imageRoots'),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '视频白名单目录（videoRoots，逗号/换行分隔）'),
            h('textarea', { className: 'dyt-area', style: { minHeight: 52 }, value: (cfg.videoRoots ?? []).join('\n'), onChange: () => {} }),
            h('button', { className: 'dyt-btn', style: { marginTop: 6 }, onClick: () => {
              const els = document.querySelectorAll('.dyt-card textarea')
              const el = els[1]
              if (!el) return
              save({ videoRoots: el.value.split(/\n|,/).map((s) => s.trim()).filter(Boolean) }, 'videoRoots 已保存')
            } }, '保存 videoRoots'),
          ),
        ),
        // 互动
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '互动（全部默认关；CDP 页面操作，选择器未实测 unverified）'),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '点赞', on: cfg.likeOn === true, onToggle: () => save({ likeOn: !(cfg.likeOn === true) }) }),
            Switch({ label: '收藏', on: cfg.favOn === true, onToggle: () => save({ favOn: !(cfg.favOn === true) }) }),
            Switch({ label: '评论', on: cfg.commentOn === true, onToggle: () => save({ commentOn: !(cfg.commentOn === true) }) }),
          ),
          h('div', { className: 'dyt-row2', style: { marginTop: 10 } },
            SetNum({ label: '每天点赞上限', value: cfg.likePerDay, min: 0, max: 200, hint: '0=不限', onSave: (n) => save({ likePerDay: n }) }),
            SetNum({ label: '每天收藏上限', value: cfg.favPerDay, min: 0, max: 200, hint: '0=不限', onSave: (n) => save({ favPerDay: n }) }),
            SetNum({ label: '每天评论上限', value: cfg.commentPerDay, min: 0, max: 200, hint: '0=不限', onSave: (n) => save({ commentPerDay: n }) }),
          ),
        ),
        // 巡检
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '巡检（只读 + 本地落盘；总闸/静默时段约束自动与手动巡检）'),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '自动巡检', on: cfg.autoRun === true, onToggle: () => save({ autoRun: !(cfg.autoRun === true) }) }),
            Switch({ label: '总闸（暂停自动）', on: cfg.autoPaused === true, onToggle: () => save({ autoPaused: !(cfg.autoPaused === true) }, cfg.autoPaused ? '总闸已解除' : '总闸已开启：巡检/唤醒暂停') }),
            h('button', { className: 'dyt-btn', onClick: async () => {
              try {
                const r = await postJson('/__dy/patrol', {})
                toast('ok', r.message || '巡检完成')
                reload()
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            } }, '手动巡检一轮'),
          ),
          h('div', { className: 'dyt-row2', style: { marginTop: 10 } },
            h('div', { className: 'dyt-field', style: { flex: 2 } },
              h('label', null, '关注关键词（逗号/换行分隔；空 = 用发现流）'),
              h('input', { className: 'dyt-input', value: (cfg.keywords ?? []).join(','), onChange: () => {} }),
              h('button', { className: 'dyt-btn', style: { marginTop: 6 }, onClick: () => {
                const inputs = document.querySelectorAll('.dyt-card input.dyt-input')
                const el = inputs[inputs.length - 1]
                if (!el) return
                save({ keywords: el.value.split(/,|，|\n/).map((s) => s.trim()).filter(Boolean) }, '关键词已保存')
              } }, '保存关键词'),
            ),
            SetNum({ label: '巡检间隔分钟', value: cfg.autoEveryMinutes, min: 5, max: 1440, onSave: (n) => save({ autoEveryMinutes: n }) }),
            SetNum({ label: '每天最多几轮', value: cfg.runsPerDay, min: 0, max: 48, hint: '0=不限', onSave: (n) => save({ runsPerDay: n }) }),
            SetNum({ label: '每轮挑几条', value: cfg.pickPerRound, min: 1, max: 10, onSave: (n) => save({ pickPerRound: n }) }),
            SetNum({ label: '只读限速/分', value: cfg.readPerMinute, min: 1, max: 120, onSave: (n) => save({ readPerMinute: n }) }),
          ),
          h('div', { className: 'dyt-field' },
            h('label', null, '静默时段 HH:MM-HH:MM（支持跨午夜；空 = 不限）'),
            h('input', { className: 'dyt-input', value: cfg.quietHours ?? '', onChange: () => {} }),
            h('button', { className: 'dyt-btn', style: { marginTop: 6 }, onClick: () => {
              const inputs = document.querySelectorAll('.dyt-card input.dyt-input')
              const el = inputs[inputs.length - 1]
              if (!el) return
              save({ quietHours: el.value.trim() }, '静默时段已保存')
            } }, '保存静默时段'),
          ),
        ),
        // 模型
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '模型智能（默认关；线路自动发现 → Qwen/智谱预设 → 自定义）'),
          h('div', { className: 'dyt-quick-row' },
            Switch({ label: '模型开关', on: cfg.modelOn === true, onToggle: () => save({ modelOn: !(cfg.modelOn === true) }) }),
            Switch({ label: '智能挑选 smartPick', on: cfg.smartPick === true, onToggle: () => save({ smartPick: !(cfg.smartPick === true) }) }),
            Switch({ label: '价值判断 valueNote', on: cfg.valueNote === true, onToggle: () => save({ valueNote: !(cfg.valueNote === true) }) }),
            h('button', { className: 'dyt-btn', onClick: async () => {
              try {
                const r = await postJson('/__dy/model/test', {})
                toast(r.ok ? 'ok' : 'bad', r.ok ? `连通 OK（${r.provider}/${r.model}，${r.ms}ms）` : '失败：' + (r.error || ''))
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            } }, '测试模型'),
          ),
          h('div', { className: 'dyt-sub2', style: { margin: '8px 0' } },
            `当前状态：${model.found ? `已找到线路 ${model.provider}/${model.model}（密钥来源 ${model.source}）` : '未找到可用线路'}${model.routeError ? ' · ' + model.routeError : ''}`),
          h('div', { className: 'dyt-row2' },
            h('div', { className: 'dyt-field' },
              h('label', null, '模型线路'),
              h('select', { className: 'dyt-select', value: cfg.modelProvider ?? 'auto', onChange: (e) => save({ modelProvider: e.target.value }) },
                h('option', { value: 'auto' }, 'auto（宿主默认/自动发现）'),
                h('option', { value: 'qwen' }, 'Qwen'),
                h('option', { value: 'zhipu' }, '智谱'),
                h('option', { value: 'custom' }, '自定义'),
              ),
            ),
            h('div', { className: 'dyt-field' },
              h('label', null, '模型名（空 = 线路默认）'),
              h('input', { className: 'dyt-input', value: cfg.modelName ?? '', onChange: () => {} }),
            ),
            h('div', { className: 'dyt-field' },
              h('label', null, '自定义接口地址（仅 https 公网）'),
              h('input', { className: 'dyt-input', value: cfg.modelBaseUrl ?? '', onChange: () => {} }),
            ),
            h('div', { className: 'dyt-field' },
              h('label', null, '自定义密钥环境变量名'),
              h('input', { className: 'dyt-input', value: cfg.modelKeyEnv ?? '', onChange: () => {} }),
            ),
          ),
          h('div', { className: 'dyt-quick-row' },
            h('input', { className: 'dyt-input', style: { flex: 2, minWidth: 0 }, type: 'password', placeholder: 'API Key（只写不回显；需先选非 auto 线路）', value: apiKey, onChange: (e) => setApiKey(e.target.value) }),
            h('button', { className: 'dyt-btn', onClick: async () => {
              try {
                await postJson('/__dy/settings', { modelApiKey: apiKey.trim() })
                setApiKey('')
                toast('ok', '密钥已保存（不回显）')
                reload()
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            } }, '保存密钥'),
            h('button', { className: 'dyt-btn', onClick: async () => {
              try {
                await postJson('/__dy/settings', { clearModelKey: true })
                toast('ok', '本地密钥已清除')
                reload()
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            } }, '清除密钥'),
          ),
        ),
        // 唤醒
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '负责会话唤醒（默认关；类型仅发布结果/巡检新发现）'),
          (() => {
            const w = pond?.wake ?? {}
            return h('div', null,
              h('div', { className: 'dyt-sub2', style: { marginBottom: 8 } },
                `待处理 ${w.pending ?? 0} · 上次投递 ${w.lastWakeAt ? String(w.lastWakeAt).slice(0, 19).replace('T', ' ') : '无'} · ${w.lastResult || ''}${w.lastError ? ' · ' + w.lastError : ''}`),
              h('div', { className: 'dyt-quick-row' },
                Switch({ label: '唤醒', on: w.on === true, onToggle: () => save({ wakeOn: !(w.on === true) }) }),
                Switch({ label: '暂停投递（不停入队）', on: w.paused === true, onToggle: () => save({ wakePaused: !(w.paused === true) }) }),
                h('button', { className: 'dyt-btn', onClick: async () => {
                  try {
                    const r = await postJson('/__dy/wake/test', {})
                    toast('ok', '测试唤醒已发送：' + (r.sessionId || ''))
                  } catch (e) {
                    toast('bad', String(e?.message ?? e))
                  }
                } }, '发送测试唤醒'),
              ),
              h('div', { className: 'dyt-field', style: { marginTop: 10 } },
                h('label', null, '负责会话 id（session-... 格式）'),
                h('input', { className: 'dyt-input', value: w.sessionId ?? '', onChange: () => {} }),
                h('button', { className: 'dyt-btn', style: { marginTop: 6 }, onClick: () => {
                  const inputs = document.querySelectorAll('.dyt-card input.dyt-input')
                  const el = inputs[inputs.length - 1]
                  if (!el) return
                  save({ wakeSessionId: el.value.trim() }, '负责会话已保存')
                } }, '保存负责会话'),
              ),
            )
          })(),
        ),
        // 运行日志 / 接口台账
        h('div', { className: 'dyt-card', style: { marginBottom: 12 } },
          h('h4', null, '运行日志与接口台账'),
          h('div', { className: 'dyt-quick-row' },
            h('button', { className: 'dyt-btn', onClick: loadRunlog }, '刷新运行日志'),
            h('button', { className: 'dyt-btn', onClick: () => setLedOpen(!ledOpen) }, ledOpen ? '收起接口台账' : '展开接口台账'),
          ),
          runlog
            ? h('div', { className: 'dyt-pre', style: { marginTop: 10 } },
                runlog.length === 0 ? '（暂无日志）' : runlog.map((r) => `${String(r.ts ?? '').slice(0, 19).replace('T', ' ')} [${r.type}] ${r.summary || r.error || ''}`).join('\n'))
            : null,
          ledOpen
            ? h('div', { style: { marginTop: 10 } },
                ledger.map((l) =>
                  h('div', { key: l.id, className: 'dyt-sub2', style: { padding: '4px 0', borderBottom: '1px solid var(--dyt-border)' } },
                    h('span', { className: l.status === 'verified' ? 'dyt-badge ok' : 'dyt-badge warn' }, l.status),
                    ` ${l.name} · ${l.api} · ${l.access}`),
                ))
            : null,
        ),
        h('div', { className: 'dyt-faint2' },
          `通道：${pond?.channel?.up ? `在线（端口 ${pond?.channel?.port}）` : '未启动'} · profile：${pond?.channel?.profileDir ?? ''} · CDP 仅回环且无鉴权，禁止暴露公网/局域网`),
      )
    }

    // ── 面板 ────────────────────────────────────────────────

    function Panel() {
      const [pond, setPond] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [loadErr, setLoadErr] = React.useState('')
      const [tab, setTab] = React.useState('history')
      const [toastMsg, setToastMsg] = React.useState(null)

      const toast = (kind, text) => {
        setToastMsg({ kind, text: String(text ?? '').slice(0, 400) })
        setTimeout(() => setToastMsg(null), 6000)
      }

      const loadPond = React.useCallback(async (silent) => {
        if (!silent) setLoading(true)
        try {
          const r = await getJson('/__dy/state')
          setPond(r)
          setLoadErr('')
        } catch (e) {
          setLoadErr(String(e?.message ?? e))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        loadPond(false)
        const t = setInterval(() => loadPond(true), 60000)
        return () => clearInterval(t)
      }, [loadPond])

      const cfg = pond?.config ?? {}
      const stats = pond?.stats ?? {}

      const hero = h('div', { className: 'dyt-hero' },
        h('div', { className: 'dyt-ava' }, '抖'),
        h('div', { style: { flex: '1 1 200px', minWidth: 0 } },
          h('p', { className: 'dyt-name' }, '抖音潮'),
          h('div', { className: 'dyt-lv' },
            h('span', null, `Lv.${stats.level ?? 1}`),
            h('span', { className: 'dyt-track' }, h('i', { style: { width: `${stats.step ? Math.min(100, ((stats.xpIn ?? 0) / stats.step) * 100) : 0}%` } })),
            h('span', null, `${stats.xpIn ?? 0}/${stats.step ?? 200} XP`),
            h('span', null, `累计 ${stats.items ?? 0} 条`),
          ),
        ),
        h('div', { className: 'dyt-meta' },
          h('div', null, pond?.account?.login ? '已登录' : pond?.account?.unknown ? '登录态未知' : '未登录'),
          h('div', null, pond?.channel?.up ? '通道在线' : '通道未启动'),
          h('div', null, `v${pond?.version ?? '?'}`),
        ),
      )

      const riskBanner = pond?.risk?.cooling
        ? h('div', { className: 'dyt-risk on' },
            `风控冷却中（至 ${pond.risk.until}）：${pond.risk.reason || ''} · 冷却期只拦写操作，读操作不受影响`,
            h('button', {
              className: 'dyt-btn',
              onClick: async () => {
                try {
                  await postJson('/__dy/risk/clear', {})
                  toast('ok', '已解除冷却')
                  loadPond(true)
                } catch (e) {
                  toast('bad', String(e?.message ?? e))
                }
              },
            }, '解除冷却'),
          )
        : null

      const quick = h('div', { className: 'dyt-quick' },
        h('div', { className: 'dyt-quick-row' },
          h('span', { className: 'dyt-sub2' }, '快捷开关'),
          Switch({
            label: '总闸',
            on: cfg.autoPaused === true,
            onToggle: async () => {
              try {
                await postJson('/__dy/settings', { autoPaused: !(cfg.autoPaused === true) })
                toast('ok', cfg.autoPaused ? '总闸已解除' : '总闸已开启：巡检/唤醒暂停')
                loadPond(true)
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            },
            title: '暂停所有自动动作',
          }),
          Switch({
            label: '发布默认干跑',
            on: cfg.dryRunDefault !== false,
            onToggle: async () => {
              try {
                await postJson('/__dy/settings', { dryRunDefault: cfg.dryRunDefault === false })
                loadPond(true)
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            },
          }),
          Switch({
            label: '写总闸',
            on: cfg.allowWrites === true,
            onToggle: async () => {
              try {
                await postJson('/__dy/settings', { allowWrites: !(cfg.allowWrites === true) })
                toast('ok', cfg.allowWrites ? '写总闸已关闭' : '写总闸已打开（真实写仍需 dry:false + confirm）')
                loadPond(true)
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            },
          }),
          Switch({
            label: '自动巡检',
            on: cfg.autoRun === true,
            onToggle: async () => {
              try {
                await postJson('/__dy/settings', { autoRun: !(cfg.autoRun === true) })
                loadPond(true)
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            },
          }),
          Switch({
            label: '唤醒',
            on: cfg.wakeOn === true,
            onToggle: async () => {
              try {
                await postJson('/__dy/settings', { wakeOn: !(cfg.wakeOn === true) })
                loadPond(true)
              } catch (e) {
                toast('bad', String(e?.message ?? e))
              }
            },
          }),
          h('button', { className: 'dyt-btn', onClick: () => loadPond(true) }, '刷新'),
        ),
      )

      const tabBar = h('div', { className: 'dyt-tabs' },
        TABS.map((t) =>
          h('button', { key: t.key, className: tab === t.key ? 'on' : '', onClick: () => setTab(t.key) }, t.label),
        ),
      )

      let content = null
      if (tab === 'history') content = h(HistoryTab, { pond })
      else if (tab === 'memory') content = h(MemoryTab, { pond })
      else if (tab === 'diary') content = h(DiaryTab, { pond })
      else if (tab === 'discover') content = h(DiscoverTab, { toast })
      else if (tab === 'feed') content = h(FeedTab, { toast })
      else if (tab === 'publish') content = h(PublishTab, { pond, reload: () => loadPond(true), toast })
      else content = h(SettingsTab, { pond, reload: () => loadPond(true), toast })

      return h('div', { className: 'dyt' },
        h('div', { className: 'dyt-inner' },
          hero,
          riskBanner,
          quick,
          toastMsg ? h('div', { className: 'dyt-toast ' + toastMsg.kind, role: 'status' }, toastMsg.text) : null,
          !pond && loading
            ? h('div', { className: 'dyt-card', style: { marginTop: 12 } }, h('div', { className: 'dyt-empty' }, '读取中…'))
            : null,
          !pond && !loading && loadErr
            ? h('div', { className: 'dyt-card', style: { marginTop: 12 } },
                h('div', { className: 'dyt-bad' }, loadErr),
                h('button', { className: 'dyt-btn', style: { marginTop: 8 }, onClick: () => loadPond(false) }, '重试'),
              )
            : null,
          pond ? tabBar : null,
          pond ? h('div', { className: 'dyt-body' }, content) : null,
        ),
      )
    }

    /** 默认图标：蓝色系角色头像（内联 base64，侧栏与面板共用，默认 20×20） */
    const DOUYIN_ICON = 'data:image/jpeg;base64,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'
    function TideIcon(props) {
      const size = (props && props.size) || 20
      return h('img', {
        src: DOUYIN_ICON,
        width: size,
        height: size,
        alt: '',
        draggable: false,
        'aria-hidden': true,
        style: { display: 'block', width: size, height: size, borderRadius: '50%', objectFit: 'cover' },
      })
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'douyin-tide')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'douyin-tide: 面板样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) {
          console.warn('[douyin-tide] 拿不到 slots 服务，面板未注册')
          return
        }
        slots.inject('sidebar.panellist', () =>
          slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 88, label: '抖音潮' },
            () => h(TideIcon),
          ),
        )
        slots.inject('main', () =>
          slots.register({ name: 'main', key: PANEL_ID }, () => h(Panel)),
        )
      },
    }
  },
})
