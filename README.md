# 抖音潮（douyin-tide）v0.1.1

> v0.1.1（2026-12-21）：DSH 0.3.0-rc.4 兼容性复查——临时加载成功；只读探针 `dy_me` 返回 `channelUp=false` 且无报错（未拉起浏览器）；复查时插件保持禁用（不启用能力、不对外发内容）。含上次发布后本地已过单测的只读校准/诊断改动（真实发布仍 unverified，写闸门不变）；发布卫生清理。

把抖音接进 DSH：搜索、视频/图文作品详情、评论、博主资料、发现流、图文与视频作品 CDP 发布（默认干跑）、点赞/收藏/评论（默认关）、巡检历史墙/记忆/日记与月度归档、模型线路自动发现、风控熔断、总闸/静默时段与负责会话唤醒。

- 零 npm 依赖；纯 Node ESM + CDP；无 JSX、无构建、UTF-8 无 BOM
- 兼容：`package.json` 的 `engines.node >=22`、`engines.dsh >=0.3.0-rc.4 <0.5.0`（`dsh.compatibility.dsh` 同；0.1.1 会话控制器调用对齐 0.3.0 新签名，下界提到 0.3.0-rc.4）。历史记录：2026-12-20 在本机 DSH **0.2.2-rc.3** 临时 profile 用 `douyin-tide-0.1.0.tgz` 真装通过（写入 dependencies + bundles，28 文件）；2026-12-21 在 **0.3.0-rc.4** 上**临时加载成功**并跑只读探针 `dy_me`——返回 `channelUp=false`（专用浏览器通道未启动、未拉起浏览器、未验证登录态），无报错；复查时插件保持禁用、未对外发任何内容。
- 数据目录：`$DSH_HOME/douyin-tide/`（未设 `DSH_HOME` 则 `~/.dsh/douyin-tide/`），不进 npm 包目录
- 专用浏览器：独立 Edge/Chromium profile（`<dataDir>/edge-profile/`）+ 专用 CDP 调试端口（默认 **9344**，避开 9341/9343 等已有端口，设置可改）
- 登录：面板「设置 → 账号 → 扫码登录」截取登录页二维码（可选创作者中心 `creator.douyin.com` 或主站 `www.douyin.com` 登录页；2026-12-20 登录态真机验证）；失败如实报错并保留「打开登录页 + 手动扫码 + 刷新登录状态」兜底；cookie 探针 `sessionid`（域 `douyin.com`）；不导入、不保存明文 cookie；**状态检查不拉起浏览器**
- 面板 7 个标签：历史 / 记忆 / 日记 / 发现 / 作品流 / 发布 / 设置

## 工具（13 个 `dy_*`）

| 工具 | 说明 | 默认 |
|---|---|---|
| `dy_me` | 当前登录态（cookie 探针，不回显 cookie 值） | 只探通道，不拉浏览器 |
| `dy_search` | 搜索视频/用户（返回 secUid，2026-12-20 真机验证） | 只读 |
| `dy_video` | 视频/图文作品详情（2026-12-20 真机验证） | 只读 |
| `dy_comments` | 作品评论（2026-12-20 真机验证） | 只读 |
| `dy_user` | 博主资料与作品列表（secUid 从 dy_search/dy_video 拿；2026-12-20 真机验证） | 只读 |
| `dy_feed` | 推荐/发现流（做不了就明确报错，不编造；2026-12-20 真机验证） | 只读 |
| `dy_post_image` | 图文作品发布（1–35 张图，页面注明不支持 gif；2026-12-20 只读 DOM 校准上传入口，真实发布 unverified） | 干跑默认开 |
| `dy_post_video` | 视频作品发布（1 个视频；2026-12-20 只读 DOM 校准上传入口，真实发布 unverified） | 干跑默认开 |
| `dy_like` | 点赞 | likeOn 默认关 |
| `dy_fav` | 收藏 | favOn 默认关 |
| `dy_comment` | 评论 | commentOn 默认关 |
| `dy_inbox_pending` | 唤醒待处理事件 | — |
| `dy_inbox_ack` | 确认待处理事件 | — |

> 工具数说明：任务书建议 10–12 个；因抖音视频发布是与图文独立的工具，共 13 个，均已列出未隐藏。

工具 `parameters` 统一经 `lib/tools.js` 的 `toToolParameters()` 编译为标准 JSON Schema（`type:object / properties / required / additionalProperties:false`）；工具输出统一经 `losslessJson()`（递归去 undefined），保证可 JSON 往返。

## 路由（31 条 `/__dy/*`）

| 路由 | 方法 | 说明 |
|---|---|---|
| `/__dy/state` | GET | 面板整包（首屏只探端口，不拉浏览器） |
| `/__dy/settings` | GET/POST | 设置读写；模型密钥只写不回显 |
| `/__dy/login/status` | GET | 通道 + 登录态（通道未启动不拉起） |
| `/__dy/login/start` | POST | 打开/复用抖音登录页并截取二维码 PNG（只读，不扫码不登录；2026-12-20 真机验证） |
| `/__dy/login/poll` | POST | 轮询登录态 + 登录页是否还在（不截图） |
| `/__dy/login/open` | POST | 在专用浏览器打开抖音登录页（拉起通道，兜底入口；可选创作者中心/主站） |
| `/__dy/login/check` | GET | 刷新登录状态（拉起通道） |
| `/__dy/publish` | POST | 图文发布（dry 默认 true；真实需三重闸门） |
| `/__dy/publish/video` | POST | 视频发布（dry 默认 true；真实需三重闸门） |
| `/__dy/posts` | GET | 发布记录（图文/视频/干跑/失败都记） |
| `/__dy/search` | GET | 搜索（2026-12-20 真机验证） |
| `/__dy/video` | GET | 作品详情（2026-12-20 真机验证） |
| `/__dy/comments` | GET | 评论（2026-12-20 真机验证） |
| `/__dy/user` | GET | 博主资料与作品（2026-12-20 真机验证） |
| `/__dy/feed` | GET | 发现流（2026-12-20 真机验证，失败如实报错） |
| `/__dy/history` | GET | 历史墙数据 |
| `/__dy/memory` | GET | 记忆 |
| `/__dy/diary` | GET | 当天/指定日日记 |
| `/__dy/diary/archive` | GET | 月度归档 |
| `/__dy/runlog` | GET | 运行日志 |
| `/__dy/risk` | GET | 风控状态 |
| `/__dy/risk/clear` | POST | 解除冷却 |
| `/__dy/patrol` | POST | 手动巡检一轮 |
| `/__dy/wake` | GET/POST | 唤醒状态/设置 |
| `/__dy/wake/test` | POST | 测试唤醒 |
| `/__dy/model/status` | GET | 模型密钥/线路状态（无 key 原文） |
| `/__dy/model/routes` | GET | 宿主线路发现结果 |
| `/__dy/model/test` | POST | 测试模型（错误 redact） |
| `/__dy/like` | POST | 点赞（开关默认关） |
| `/__dy/fav` | POST | 收藏（开关默认关） |
| `/__dy/comment` | POST | 评论（开关默认关） |

## 接口台账（面板与本文档同源）

| 接口 | 形态 | 分级 | 状态 |
|---|---|---|---|
| 搜索作品 | `GET /aweme/v1/web/search/item/?device_platform=webapp&aid=6383&channel=channel_pc_web&search_channel=aweme_video_web…` | CDP 页内 fetch | **verified**（2026-12-20 登录态） |
| 作品详情 | `GET /aweme/v1/web/aweme/detail/?…&request_source=600&origin_type=video_page` | CDP 页内 fetch | **verified**（2026-12-20 登录态） |
| 作品评论 | `GET /aweme/v1/web/comment/list/` | CDP 页内 fetch | **verified**（2026-12-20 登录态） |
| 博主资料 | `GET /aweme/v1/web/user/profile/other/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id=…` | CDP 页内 fetch | **verified**（2026-12-20 登录态） |
| 博主作品列表 | `GET /aweme/v1/web/aweme/post/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id=…` | CDP 页内 fetch | **verified**（2026-12-20 登录态；`/user/aweme/post/` 会 404） |
| 推荐/发现流 | `GET /aweme/v1/web/tab/feed/` | CDP 页内 fetch | **verified**（2026-12-20 登录态） |
| 图文发布 | CDP `creator.douyin.com/creator-micro/content/upload` | CDP | **unverified**（2026-12-20 只读 DOM 校准了上传页 tab / `input[type=file][accept*="image"]` multiple / 内容管理页 `作品 (N)`；真实上传、编辑器、发布键未实测，仍按 unverified） |
| 视频发布 | CDP 同上 | CDP | **unverified**（2026-12-20 只读 DOM 校准了默认「发布视频」tab / `input[type=file][accept*="video"]` multiple=false；真实上传、编辑器、发布键未实测，仍按 unverified） |
| 登录态探针 | CDP `Storage.getCookies`（`sessionid` @ douyin.com） | CDP | **verified**（2026-12-20 登录态） |
| 登录页二维码截取 | CDP `Page.captureScreenshot` 按元素裁剪 | CDP | **verified**（2026-12-20 面板出码成功；页面改版可能失效） |

抖音 Web API 需要 `a_bogus`/`msToken` 等签名。本插件的只读路径是 **CDP 页内 fetch**（在专用浏览器的 `www.douyin.com` 页面上下文里带 cookie 发请求；页面自身会补 `a_bogus`/`msToken`/`verifyFp` 等参数）。2026-12-20 已在登录态真机验证搜索、作品详情、评论、博主资料/作品列表、发现流；外部签名服务仍只留 `signServiceUrl` 配置位与校验，未接入实现细节（签名形态未验证），配了也不会被使用。

## 安全边界

- **浏览器可执行文件**：默认探测本机 Edge/Chromium；可用环境变量 `DOUYIN_TIDE_BROWSER` 指定可执行路径（只应指向可信浏览器；env 是信任边界）。
- **专用 profile**：登录态只存在 `<dataDir>/edge-profile/`，不读取/导入其它浏览器 profile 或明文 cookie。
- **CDP 端口**：只监听回环 `127.0.0.1`（拉起参数显式 `--remote-debugging-address=127.0.0.1`）；CDP 协议本身**无鉴权**，同机进程可访问，且调试端口存在 DNS rebinding 风险——**不要把端口暴露到公网/局域网**，也不要用隧道/反代转发；端口被非浏览器进程占用（响应缺少 `Browser` 头）会明确拒绝。
- **模型与签名服务出站**：`modelBaseUrl` / `signServiceUrl` 只允许 `https://`，拒绝 URL 内用户名/密码、`localhost`/`.local`/`.internal` 主机名、回环/私网/链路本地字面 IP（IPv4 全段位；IPv6 先展开 8 组再判：`::/128`、`::1`、`::ffff:0:0/96` 按内嵌 IPv4 判、`64:ff9b::/96` 整体拒绝、`2002::/16` 按内嵌 IPv4 判、`fc00::/7`、`fe80::/10`、`ff00::/8`；解析失败含 zone-id 一律 fail-closed）；并对每个域名做 **DNS 解析校验**（A/AAAA 全部解析结果，任一命中本机/内网/回环/链路本地/组播即拒绝；解析失败也拒绝）；`fetch` 一律 `redirect: 'error'` 不跟随跳转，响应体有字节上限（模型 2MB、只读 HTTP 4MB）。
- **TOCTOU 残余风险（如实声明）**：DNS 预检与 `fetch` 实际连接之间的解析结果**未钉住 IP**（Node 全局 fetch 无法注入自定义 `lookup`；插件零依赖、不引入 undici Agent/自建传输，以免超出审查范围）。适用前提：插件只在本机可信环境使用，DNS 重绑定窗口极短且仅影响模型线路/签名服务这类「使用者自配的 URL」；建议生产环境配合出站防火墙/代理兜底。若宿主后续提供钉 IP 能力（自定义 dispatcher），应优先改用。
- **面板路由纵深防御**：非 GET/HEAD 请求做同源校验（Origin/Referer 主机必须与 Host 一致，缺失时放行——DSH webServer 宿主级鉴权状态未核实，unverified）；带 body 的请求 content-type 必须为 `application/json`；请求体读取有 2MB 上限。
- **发布图片**：只允许 `dataDir` 或 `settings.imageRoots`（默认空数组）内的普通文件；拒绝符号链接/目录；校验文件头魔数（JPEG/PNG/GIF/WEBP/BMP/AVIF）；单张 ≤20MB；数量 1–35 张（2026-12-20 只读 DOM：页面写「最多支持上传35张图片，图片格式不支持gif格式」，内容管理页有 1 张图图文实例；gif 扩展名在发布文本校验层拒收）；错误不回显完整路径。工具与面板 `/__dy/publish` 走同一校验。
- **发布视频**：只允许 `dataDir` 或 `settings.videoRoots` 内的普通文件；容器魔数覆盖 MP4/MOV/M4V（ftyp）、AVI（RIFF）、WebM/MKV（EBML）、FLV，其它容器拒收；大小上限默认 500MB（`videoMaxMb` 可配置）。
- **本地密钥**：`model-secret.json` 以 `0600` 权限原子写入（临时文件 + rename；chmod 为 Windows best-effort，包 try/catch 不打断写入）——即 **POSIX 0600；Windows 尽力而为（仅依赖目录 ACL）**；状态与错误一律脱敏，不回显 key。
- **截图**：`shots` 只能写 `<dataDir>/shots/`（路径越界拒绝）。
- **面板渲染**：链接/封面用白名单（https + 抖音官方域/官方图床 douyinpic/zjcdn/byteimg/douyinstatic；拒绝 data:/javascript:/任意外域），图片 `referrerPolicy:'no-referrer'`，作品 id 拼链接前做白名单校验；不使用 innerHTML 渲染外部内容，面板只渲染文本。
- **总闸语义**：`autoPaused` 只暂停自动巡检/唤醒投递（手动巡检入口同样受总闸约束），**不拦手动写**（手动发布/互动仍受三重闸门、风控冷却与每日额度约束，有意设计）。

## 写闸门（发布/互动共用）

1. `dry` 默认 true（干跑：只做本地校验，不打开页面、不上传文件、不点发布、不联网写）
2. 真实写：`dry:false` + `confirm:true`（面板「我确认」勾选）
3. 面板「写总闸」`allowWrites:true`
4. 风控冷却中拒写（**不联网**）；单飞锁（并发 409）；每日额度（`postPerDay` 图文+视频合计 / `likePerDay` / `favPerDay` / `commentPerDay`，0=不限）
5. 自动任务另需 `allowWrites===true && dryRunDefault===false` 才真写，否则只记录拟执行/干跑
6. 失败如实报错并记 `posts.json`（带 error 摘要），不写假成功

## 发布细节（2026-12-20 真机只读 DOM 校准；真实上传/编辑器/发布键未实测，unverified）

**2026-12-20 真机只读 DOM 校准（专用 Edge 9344，已登录；新开自有标签页，只读采样，结束已关闭，原有页面保留；未上传/未填内容/未点发布/未登录）拿到：**

- 发布页 `https://creator.douyin.com/creator-micro/content/upload`（SPA，标题「抖音创作者中心」）；tab 容器 `.tab-container-*`，tab 项 `.tab-item-*`（hash 会变，按文本匹配）：`发布视频`（默认 active）/`发布图文`/`发布全景视频`/`发布文章`
- 视频 tab：`input[type=file]` 仅 1 个，`accept="video/x-flv,video/mp4,video/x-m4v,video/*,.flv,.avi,.wmv,.webm,.ts,.mp4,.mpeg4,.mov,.m4v,.mpg,.mkv,.m4"`，`multiple=false`；按钮「上传视频」；页面写支持 1 小时内 / 16G 内视频（插件仍按默认 500MB 可配置上限校验）
- 图文 tab（点「发布图文」后）：页面同时存在 **2 个** `input[type=file]`——第一个仍是视频 accept，第二个才是图片 `accept="image/png,image/jpeg,image/jpg,image/bmp,image/webp,image/tif"`、`multiple=true`；按钮「上传图文」；页面写「最多支持上传35张图片，图片格式不支持gif格式」「图片文件大小不超过50MB」（插件仍保守单张 ≤20MB，并拒收 gif）；**旧代码取页面第一个 `input[type=file]` 会把图片灌进视频输入框，已改为按 `input[type=file][accept*="image"]` 精确选择**
- 内容管理页 `https://creator.douyin.com/creator-micro/content/manage`：可只读访问；页头有 `作品 (N)` 按钮（本次读到 `作品 (42)`，N 可用正则 `作品\s*[（(]\s*(\d+)\s*[）)]` 解析）；列表里有 `1张` 的图文实例（据此下限改为 1）
- 未拿到（需要真实上传才能看，本轮红线不碰）：上传后的编辑器 DOM（标题 input 的 placeholder、正文 contenteditable/富文本或 textarea 选择器、正文 placeholder）、「发布」按钮的真实选择器/文案/disabled 条件、原创声明/同步授权/确认弹窗、成功提示/跳转时序。所以编辑器/发布键仍沿用既往适配器记录并加宽候选，台账状态**保持 `unverified`**，需真机（人工）发布确认。

**流程实现（含错误码与诊断）：**

- 必须 **fresh 标签页**：旧页 SPA 会僵（setFiles 后上传不触发），发布前关同域旧页
- 图文：等发布页壳（tab/input，15s）→ 点「发布图文」→ 等 `input[type=file][accept*="image"]`（10s；按 accept 选，不取页面第一个 input）→ 挂图（1–35 张）→ 等编辑器（`input[placeholder*="添加作品标题"]` / 加宽候选 `input[placeholder*="作品标题"]` / `.zone-container.editor-kit-container`，30s）→ 填标题（≤30 字可空，写后回读核对）→ 正文编辑器注入 → 找非 disabled 的「发布」按钮 → 点「发布」→ 等 URL 含 `/content/manage` 或页面含「发布成功」（30s）→ 只读跳/读内容管理页核对 `作品 (N)` 计数与标题是否出现
- 视频：确保在「发布视频」tab → 等 `input[type=file][accept*="video"]`（10s）→ 传 1 个视频 → 等编辑器（`input[placeholder*="填写作品标题"]` / 加宽候选，**120s**，超时明确报错）→ 填标题/正文 → 点「发布」→ 等 40s → 只读核对管理页
- `/content/manage` 与「发布成功」只代表**提交/审核中**：插件保守判定 `verified:false`、`unverified:true`、`calibrated:false`、`stage:'submitted-review'`，结果带 `manageChecked/manageCount/manageTitleFound`，需去内容管理页人工核对；管理页核对失败只如实写进 note，不假成功
- 失败明确 code + 诊断：`PublishError.code` 含 `ERR_PAGE_NOT_READY` / `ERR_LOGIN_REQUIRED` / `ERR_RISK_BLOCKED` / `ERR_IMAGE_TAB_MISSING` / `ERR_IMAGE_INPUT_MISSING` / `ERR_VIDEO_INPUT_MISSING` / `ERR_ATTACH_FAILED` / `ERR_UPLOAD_FAILED` / `ERR_UPLOAD_TIMEOUT` / `ERR_TITLE_FILL` / `ERR_BODY_FILL` / `ERR_PUBLISH_DISABLED` / `ERR_PUBLISH_BUTTON_MISSING` / `ERR_PUBLISH_FAILED` / `ERR_PUBLISH_TIMEOUT`；`detail` 附只读诊断快照（url/tabs/fileInputs/inputs/editables/buttons/publishBtn/flags/bodyText 摘要）；`posts.json` 的 error 带 `[code]` 前缀
- 标题 ≤30 字（可空），超长报错**不静默截断**；正文上限按页面实际（未实测），插件保守按 1000 字校验，超限报错
- 视频封面后置：**未接入**（面板/工具均如实注明，没有占位冒充可用；结果带 `coverUpload:'not-implemented'`）

## 巡检 / 记忆 / 日记

- 关键词挑作品（空则发现流）；判重、每轮/每天额度；挑中记历史 + 记忆
- 日记 `out/<YYYY-MM-DD>.md`（每轮重写幂等）；月报 `digest/<YYYY-MM>.md`（按天分节，同日替换）
- 模型智能（默认关）：smartPick 挑选 / smartDiary 日记 / valueNote 价值判断；失败回退模板并如实标注
- 巡检是只读 + 本地落盘，不做任何平台写操作

## 负责会话唤醒

- `wakeOn` 默认关；`wakeSessionId`（`session-...` 格式校验）；`wakeTypes` 只有 `publish`（发布结果）与 `patrol`（巡检新发现）——评论/通知源不可达，未接入
- `wakeMinGapSec` / `wakeMaxPerHour` / `wakePaused`（只暂停投递，不停采集入队）；受 `autoPaused` / `quietHours` 约束
- 投递成功才推进队列；会话忙跳过不丢；无 `sessionController` 记 409 明确错误

## 模型线路

- `auto`：DSH profile `cordis.patch.yml` 线路发现（支持 `- insert:` 包装、`- id:` 列表、`agent-default-model`、`llm-pi-ai providers` 映射/列表；坏 YAML 不崩，错误进 errors）→ 宿主默认直连 → 发现线路 → qwen/zhipu 预设 → 明确错误
- 账号登录线路只展示不冒充直连；本地密钥（`model-secret.json`）绑定 provider，`auto` 下不接受手填/未绑定密钥；状态与错误一律脱敏（不回显 key/cookie）
- 环境变量：`QWEN_DASHSCOPE_API_KEY` / `ZHIPU_API_KEY`（`~/.dsh/.env`）
- 自定义线路 `modelBaseUrl` 仅允许 `https://` 公网地址（见「安全边界」），不接受带凭据/内网/回环地址

## 风控熔断

识别 `418 / 429 / 561`、验证码/滑块/频繁/账号异常等信号后自动冷却（默认 30 分钟，可调），冷却期内写操作直接拒绝且不联网；误触发可面板手动解除。检测是启发式，不保证覆盖所有形态。

## 数据文件（全部在 dataDir，带上限与坏行容错）

`settings.json`（含 `imageRoots`/`videoRoots`/`videoMaxMb`）、`history.json`（2000）、`memory.jsonl`（500）、`out/<date>.md`、`digest/<YYYY-MM>.md`、`posts.json`（200）、`run-log.jsonl`（200）、`inbox-pending.json`（200）、`wake.json`、`wake-log.jsonl`（200）、`risk-state.json`、`risk-log.jsonl`（200）、`model-secret.json`（POSIX 0600，只写不回显；Windows 尽力而为、仅依赖目录 ACL）、`login-state.json`、`shots/`（截图仅允许写此处）、`edge-profile/`（专用浏览器 profile）

## 本地测试怎么跑

```bash
cd douyin-tide           # node --test 只能在源码/仓库目录跑；npm 发布包 files 不含 test/，装进 DSH 后没有 test/
node --test test/*.test.mjs   # 全部测试（假 fetch / 假 CDP / 临时目录，不联网、不登录、不启动真实浏览器）
node --check index.js && node --check client.js && for f in lib/*.js; do node --check "$f"; done
```

注：`oneclick.config.json` 与 `test/` 一样**不在 npm 发布 files 白名单**（仅仓库/参考包携带，供一键安装链路或本地验收使用；npm 包内不含；一键包含精简版说明，详见包内 README.md，主 README 为完整版）。

测试结果（平台差异如实声明）：
- **Windows（本机 Node v22.x）**：`node --test test/*.test.mjs` **96 项全部通过、0 失败**（2026-12-20 发布前本地复跑；新增 read 参数/限速、接口台账分级与 openPage 导航回归）。
- 测试全部使用假 fetch / 假 CDP / 临时目录，不联网、不登录、不启动真实浏览器、不碰真实数据目录。

## 测试覆盖清单

- 工具参数 schema 编译（`title` 等保留字不炸顶层）；输出无 undefined/可 JSON 往返
- 设置规整/读写/坏文件容错；风控 418/429/561/短语熔断与冷却/解除
- JSONL 账本坏行容错；历史/记忆/发布记录/日记/月报/唤醒队列与闸门
- 写闸门（缺 confirm / allowWrites=false / 冷却 / 额度 / 单飞锁）；dry 不开页不上传
- 图文/视频文件校验（魔数/大小/符号链接/白名单外/空文件/错误不回显完整路径）；SSRF URL 校验（http/私网/localhost/带凭据/合法 https/DNS 解析到私网/解析失败 fail-closed；IPv6 展开写法/NAT64 64:ff9b::/96/6to4 2002::/16/zone-id 防绕过）
- 假 CDP 发布流程（图文真实流/视频真实流成功判定 verified:false；找不到入口如实报错）
- 登录探针纯逻辑（sessionid 过期/缺失）；登录目标识别/页面提示识别/PNG 校验
- 模型 env 文件解析/redact/密钥 0600 原子写（0600 断言按 process.platform 分支）/YAML 解析/线路解析
- 面板路由存在性（静态核对，路由精确 31 条）/route 同源校验与请求体上限/无外部资源/公开文件卫生扫描 0 命中/README-locale-package 同源
- 只读层真实参数与限速器接线（search/detail/comment/user/feed；rate.take 被调用）、openPage 导航回归、接口台账分级（读 verified / 写 unverified）

## 已实测（2026-12-20 登录态真机）

1. 只读：`dy_search` 搜「示例」返回 5 条；`dy_video` 详情；`dy_comments` 评论；`dy_user` 资料与最近作品（secUid 取自 `dy_search`）；`dy_feed` 发现流
2. 登录：`dy_me` 显示 `login:true`、`sessionid` 探针有效（不回显 cookie 值）；面板扫码登录二维码截取与扫码后登录态
3. 发布的「定位」与参数：搜索/详情的真实参数已对照页面请求补齐；页面 fetch 自动带 a_bogus/msToken 等签名参数
4. 修复记录：`openPage()` 开页后显式 `Page.navigate`（Edge /json/new 忽略 url）；`dy_user` 的作品列表路径改为 `/aweme/v1/web/aweme/post/`，资料/作品补 `aid=6383&channel=channel_pc_web`；`dy_search`/`dy_video` 输出补 `secUid`

## 未验证清单（如实声明，未实测不许当已验证）

1. 图文真实发布与视频真实发布：2026-12-20 只做了真机只读 DOM 校准（上传页 tab、`input[type=file]` accept/multiple、管理页 `作品 (N)`）；真实上传后的编辑器 DOM、发布按钮真实选择器/disabled 条件、确认/原创声明/同步授权弹窗、成功跳转时序均未实测（红线不碰真实上传/发布），台账保持 `unverified`，需真机发布确认
2. 审核中判定：`/content/manage` 与「发布成功」不等于公开可见，需人工去内容管理页核对；管理页 `作品 (N)` 计数只做只读核对参考
3. 互动（点赞/收藏/评论）：CDP 页面选择器未校准，找不到按钮会如实报错
4. 外部签名服务（`signServiceUrl`）：未部署未连接，实现细节未接入
5. 唤醒真机投递（`sessionController.prompt`）、模型真机线路：仅假实现覆盖
6. 视频封面后置：未接入
7. DSH webServer 宿主级鉴权/同源机制：未能在开发环境核实（面板路由已加插件级同源校验 + content-type + 请求体上限作为纵深防御，与宿主鉴权不冲突）
8. 登录/发布页选择器随平台改版可能失效；失败会如实报错

## 局限

- 页面选择器随平台改版可能失效；失败会如实报错并带页面摘要（不吞异常）
- 抖音风控较严，请保持默认限速（读 20/分、写 3/分）与额度
- 本插件不碰微博/知乎/B站/小红书等其它平台域名与凭据

---

## 对外发声口径（默认关；本机已禁用/暂停）

模型生成的对外文本（回复 / 评论 / 发帖 / 私信等，**默认全部关闭**；本机复查时插件保持禁用、能力暂停）按 2026-12-20 定下的口径：**不主动披露是 AI（有人直接问再如实说）**；以第一人称的真实感受和口吻，像普通人随手写的，简单、短、口语、有具体反应；不用 AI 腔（不写「首先/其次/总之」、总结升华、客套空夸、排比）。该口径写在 `lib/guard.js` / `lib/inbox.js` 的模型提示里；不认同的话把所有自动 / 回复 / 发布开关保持关闭即可。
