# 开发日志与交接说明

写给下一个接手的人：这个文件假设你对本插件一无所知，也不认识上一轮会话。照顺序读，能省掉我们踩过的所有坑。

仓库：`https://github.com/eddiedon/dsh-notify-router`，默认分支 `master`。
插件在 DSH 里的行名：`include:notify-router`，包名 `@local/dsh-notify-router`，通过 junction 链接进 `~/.dsh/profiles/web/node_modules/@local/`。

---

## 一、它解决什么问题

实际使用的设备是三台：本机（Windows）、Mac、iPhone，各自通过同一入口访问，每个打开页面的浏览器都是一个独立的"设备"。外网 Windows Edge 也用过，但不是常驻的一端。

原始需求只有一句：**通知跟人走**。用的人在哪台设备上，就通知哪台；页面正被聚焦且正看着该会话时不要打扰；人离开了才推到手机。另外，**需要人动手的阻塞性事件（审批、等待回答）必须把人叫到**，开了自动审批的不需要。

## 二、架构一句话

每个打开的页面保持一条到宿主的 WebSocket，它同时是**在场信号**和**投递通道**：宿主每 4 秒 ping 一次，两次没有 pong 就 terminate，所以“这台还在不在”误差不超过 12 秒；需要提醒时，宿主直接沿这条连接把 `ring` 发下去。

没有页面心跳、没有键鼠监听、不读取任何系统状态。

## 三、文件职责

| 文件 | 作用 |
|---|---|
| `index.js` | 宿主半：WebSocket 服务端、心跳、设备表、归属判定、会话事件监听、HTTP 路由、Web Push 发送调度 |
| `client.js` | 浏览器半：连接与重连、焦点/可见性上报、收到 ring 后发声与弹通知、设置页“通知路由”面板 |
| `push.js` | VAPID（RFC 8292）+ aes128gcm（RFC 8291），只用 `node:crypto`，无第三方依赖 |
| `sw.js` | Service Worker：收推送 → `showNotification`；点击 → 聚焦或打开 `/?dshSession=<id>` |
| `cordis.patch.yml` | 往 profile 里插一行插件，配置 `vapidSubject`；`remindAfterMs`（审批二次催办，默认 45 秒，下限 5 秒）是代码默认值，需要时也在这里覆盖 |
| `test-host.mjs` | 真实 HTTP + 真实 `ws` 客户端跑宿主全链路 |
| `test-client.mjs` | 假 WebSocket / 假 DOM 跑浏览器半 |
| `test-push.mjs` | 加密与 VAPID 自检 |

## 四、协议

**连接**：`GET /api/notify-router/ws?deviceId=<uuid>&mobile=0|1`，走 `ctx.webServer.registerUpgrade`，鉴权沿用连接层默认的 `required`（必须已登录），和 `/api` 同一套 cookie。

**页面 → 宿主**

- `{type:'focus', focused:boolean, visible:boolean}` — 连上时立刻发一次，之后在 focus/blur/visibilitychange 时发
- `{type:'attention', kind:'question', key, sessionId, body}` — 页面上报了"等待回答"。不带标题：宿主只定事件标签，会话名由显示它的页面补（见下）。宿主收到后用 `ctx.sessions.get(sessionId).header.origin` 复核，子代理会话的一律丢弃。审批不走这条路：宿主自己从会话事件读。

**宿主 → 页面**

- `{type:'ring', kind:'done'|'error'|'approval'|'question', title, body, sessionId, sentAt}` — `title` 只是事件标签（回复完成 / 回复截断 / 出错 / 等待审批 / 等待回答），页面收到后用会话列表里的显示标题拼成「标签 · 会话名」；列表里没有的会话只显示标签，不露原始 ID

**宿主 → 手机（Web Push payload）**

- `{title, body, sessionId, unread}` — `unread` 是这一条推出后的未读数，Service Worker 用它设应用图标角标。每推一条加一；手机页面回到前台、或用户点开通知，则清零（见下）

**HTTP 路由**（都在 `/api/notify-router/` 前缀下，除 `sw.js` 外都要登录）

| 路由 | 方法 | 用途 |
|---|---|---|
| `state` | GET | 设置页读设备表、当前归属、未读角标数、静音列表、未读会话集合、最近 20 条判定 |
| `decision` | POST | 页面回报“是否真的响了”以及音频/权限状态 |
| `read` | POST | 手机页面回到前台时回报已读 `{deviceId, unread:0}`，宿主把未读数清零。带数字时**只降不升**，旧页面不会把新计数拨回去 |
| `push-key` | GET | 取 VAPID 公钥 |
| `subscribe` | POST | 保存推送订阅；**`mobile` 不是 true 直接 400** |
| `open` | GET | `?session=<id>` 发 302 到 `/?dshSession=<id>`（iOS 会把带参 URL 规范化掉，真重定向不会）。session 非空、≤128 字符、不含空白，否则 400；不带参数落首页 |
| `pending` | GET/POST | 待取信箱：POST `{sessionId}` 存、`{clear:true}` 清；GET 原子消费（超 2 分钟丢弃）。sessionId 同样校验非空、≤128、无空白，否则 400 |
| `mute` | GET/POST | 读改静音列表（宿主持有，跨设备一致）。POST 带 `{sessionId, muted}` |
| `sw.js` | GET | 下发 Service Worker |

## 五、状态落在哪

- `~/.dsh/profiles/<profile>/notify-router.json`：VAPID 密钥、推送订阅数组（每条含 `endpoint`/`keys`/`mobile`/`createdAt`）、`muted`（静音会话 id 数组，跨设备）、`unreadSessions`（有推送未看的会话 id 数组，角标数 = 它的长度）、`pendingSession`/`pendingSessionAt`（待取信箱）
- `~/.dsh/profiles/<profile>/notify-router.log`：**插件自己写的判定流水**，每次 apply 清空重写。排查只看这个文件，不要指望宿主 stdout——我们被它坑过：某次 stdout 突然不再写日志，导致完全失去观测

## 六、最终判定规则（按顺序）

1. 候选：每台设备（按 deviceId）只取**最近活跃的一条 socket** 参与选举——同一浏览器多标签会有多条连接，但只有最新活跃的那条算数；手机页面永不参加选举。

2. 逐台判"在场"，**判法按平台分**：
   - **Edge / Chromium**（客户端授权 IdleDetector 后上报 `screen`）：`screen === 'locked'` → 不在场；`screen === 'unlocked'` → 在场（最小化、被完全遮挡、失焦都不影响——Chromium 的遮挡检测让"被盖住"和"锁屏"在 focus/visible 上同像，只有 OS 级信号能区分）。
   - **Safari / WebKit**（无任何锁屏 API，`lockVia === 'link'`）：**连接活着就在场**。macOS 合盖后约 20–30 秒 Clamshell Sleep 断链（pmset 实证），锁屏后是否断链取决于系统睡没睡（DarkWake 窗口内可能存活几分钟，属已接受的暂态误占席）。
   - **两者都没有**（未授权 Chromium、旧客户端）：回退两要素——`focused` 与 `visible` 同时为 false 视为锁屏，出局。

3. 候选中 `lastFocusSeq` 最大（最近聚焦）的那台被选中。选举 `reason`：`focused` / `unfocused`（选中页未持焦点但可见）/ `locked`（所有桌面都不在场——锁屏或离线）/ `no-device`（没有桌面页面连接）。

4. 手机页面处于前台且**正在看的就是这个会话**（宿主向可见手机页发 `viewing` 询问，600 毫秒应答窗，超时视为不在看）→ 什么都不发。聚焦在别的会话时照常投递（会话级聚焦静默，2026-12-08 拍板）。

5. 没有被选中的桌面页面 → 推手机；有 → 沿它的连接发 `ring`。

这条是 2026-12-07/08 用户拍板的 v0.5.0 平台分治模型（见改动记录首节）。它取代了 2026-12-07 白天的两要素收敛——那天实测发现：Chromium 的遮挡检测让"被盖住"和"锁屏"在 focus/visible 上同像（误推手机根因）；macOS 锁屏并不必然断链（DarkWake 窗口内页面可以活着并抢走投递，2026-12-07 晚第二次实证）；同一 Edge 的两个标签页（新旧客户端各一）会形成两条长连接且旧标签被 `lastVisibleAt` 守卫豁免占席。`phone-newer`（手机活跃比桌面新则推手机）判据随之删除——两个时间都可能陈旧，误响空设备。

**阻塞事件的例外**：`kind` 为 `approval`/`question` 时，页面即使正看着该会话也照样响（非阻塞的 `done`/`error` 才遵守"正在看就静默"）。理由：审批会卡住整个回合。**审批 45 秒仍未决会在页面上再叫一次**（`remindAfterMs`，测试里可调小）；这一次强制推送，绕过第 4 条。前提是审批有对应的 `approval/decided` 或超时清除。

**事件来源**：审批来自会话事件 `approval/asked` / `approval/decided`，所以页面全关也能发现；等待回答没有对应的会话事件，只能由看到它的页面 `attention` 上报。

**静默项**：子代理会话（只认 `session.header.origin === 'subagent'`）、`aborted` / `blocked` / `forked` 的回合、同一 `会话+轮次` 60 秒内重复、同一 `会话+approval` 30 秒内重复。子代理检查放在 `session/event` 处理器的最顶部，它的任何事件都不进提醒逻辑；页面 `attention` 上报路径在宿主侧也用同一判法复核一遍。`max-tokens` 回合不静默，但标签是「回复截断」而不是「回复完成」。

## 七、踩过的坑（别重犯）

**用 SSE 判活是死路。** 最初用 EventSource：33 次建连、0 次断开，因为服务端写成功只代表字节进了本机发送缓冲；对端消失只能靠 TCP 超时，而 Windows 默认 keepalive 两小时、Node 默认不开。保活写几个字节永远填不满缓冲。后来换成 WebSocket + ping/pong，12 秒内必断。

**不要让页面在事件发生的那一刻再问宿主“该不该响”。** 早期实现每次提醒都发一次 `gate` 请求，外网抖一下就整条吞掉。现在宿主直接推 `ring`，页面只做一件本地判断（是否正看着）。

**“页面聚焦”不等于“看得见卡片”。** 曾经因为这条误解，审批卡片没渲染出来、声音也被抑制，回合卡了七分钟。所以阻塞事件强制发声，并且 45 秒兜底再叫一次。

**`document.hasFocus()` 会抖。** iOS 上卡片弹出抢焦点会造成 1-2 秒的失焦假象，我们因此误推过。手机是否在前台改用 `visibilityState === 'visible'`，桌面仍用焦点（桌面的"可见"几乎恒为 true，区分不了前后台）。

**工具升权审批不会通知（2026-12-07 定案，平台层无解）。** `danger-full-access` 这类工具升权审批走 dsh-user-approval 的应答链，在 DSH 界面弹卡等确认；`approval/asked` 事件确实写入了会话日志（工具调用后 2 毫秒），但它标注为 **log-only 审计事件，运行时不派发给插件的 `session/event` 监听器**——插件全程无感，不响铃不推手机。注意：单测全绿是假象，测试直接调监听函数绕过了运行时派发。要补齐只能上游把 approval/asked 作为可派发事件提供。

**同一设备会出现多条长连接（2026-12-08 定案）。** 三个来源：①iOS PWA 从挂起恢复时，挂起前排下的重连定时器与 visibilitychange/resume 在同一批次先后执行，20–40ms 内建两条（客户端重连状态机已加 attemptId 代际绑定，`4c474c9`）；②同一浏览器多个标签页（含遗留旧客户端标签）各自重连，Edge 实测 94ms 内两条；③插件 HMR/重组原地替换 client 模块时页面不刷新，旧实例闭包存活并自动重连，每重组一次多一条（Mac 曾 4 条 = 3 次重组 + 初始）。防护：宿主选举按设备只认最新活跃连接，泄漏连接不能占席、不能阻挡推送，无害；根治（SharedWorker 单例）列 P2 不做。**排查陷阱**：`session_event_search` 按 `approval/asked` 类型检索不到 log-only 事件，会误判"事件不存在"——要读原始事件流（session_event_read）。

**`?dshSession=` 不是 DSH 的深链。** 见"改动记录"第一批：官方客户端从不读这个参数，它曾经由一个社区插件消费，那个插件卸掉后链接就落空了。消费方现在是本插件的 `client.js`。

**推送只给手机。** 桌面页面自己能响，给它注册推送只会在手机订阅失效后变成"同一件事推两遍"。现在客户端按钮拦一层、宿主 `subscribe` 再拦一层（`mobile !== true` → 400），分发时也只认 `mobile === true`。

**页面连接会卡在“正在连接”。** 一个既不 open 也不 close 的尝试会让重连循环停摆，现在有 10 秒超时强制放弃重试。

**子代理过滤曾经完全失效，而测试是绿的（2026-12-01）。** DSH 传给 `session/event` 回调的是 `Session` 类实例，顶层只有 `id` 和 `header`；父会话在 `header.parentSession`，来源在 `header.origin`。早期代码读的是顶层 `session.parentId` / `session.origin`，永远是 `undefined`，于是每个子代理完成都响。测试当时伪造的会话也把 `parentId` 放顶层，和实现共享同一个错误假设，所以全绿。现在两侧都只认 `origin === 'subagent'`——`parentSession` 存在不等于子代理（side 会话、历史普通 fork 也带它，DSH 文档也明说要用 `origin` 区分），用它会误伤 side 会话。顺手修掉的连带问题：`shortId` 取前 8 字符而会话 ID 固定以 `session-` 开头（恰好 8 字符），日志里所有会话都显示成 `session-`，分不出父子，现在先去掉前缀再截；`Session` 也没有 `title`，宿主读到的永远是 `undefined`，通知标题曾回退成原始 ID，现在宿主只发事件标签，页面用会话列表的显示标题拼。

## 八、被否决的方案（别重提）

- **旁听 DSH 自己的 `/api/remote.mux`**：那是私有协议，可转发事件是写死的白名单，插件无法加逻辑流；旁听 `webserver/upgrade` 能判活，但绑死内部路径且 peer 身份不稳，放弃了。
- **页面自决 + claim 回执**：用户觉得别扭，且手机端在锁屏时根本无法决策。
- **应用层心跳 / 120 秒租约**：用户明确反对，认为用心跳判断人在不在“有点愚蠢”。
- **Bark / 飞书等第三方中继**：点开落在第三方 App，不符合“直达会话”的要求。
- **桌面统一走 Web Push**：页内通知在桌面结构性优于推送（零链路、即时），已实测否决。

## 九、怎么开发

```powershell
cd C:\Users\eddie\Documents\GitHub\dsh-notify-router
node --check index.js; node --check client.js
node test-host.mjs; node test-client.mjs; node test-push.mjs
```

改完**宿主代码不需要重启 DSH**：用 `plugin_manager` 把 `include:notify-router` 先 `enabled:false` 再 `enabled:true`，触发 profile 重组，已链接包会被原地替换（DSH 默认启用 HMR）。`changed:true` 才真的重组，原本就是 true 时空转。

改完**客户端代码只需刷新页面**（Ctrl+F5 / 手机上从后台划掉再开）。

重组会让所有连接断开一次，页面会自己连回来（重连带退避，最长 30 秒）。

判断是否真的生效：看 `notify-router.log` 有没有新内容、`plugin_manager list_plugins` 里 `include:notify-router` 的 `fiberPhase` 是不是 `active`。

**注意沙箱**：仓库在工作区之外，`apply_patch` 与 `git` 都需要 `sandbox_permissions: danger-full-access`，会被要求批准；把改动攒成一批再动手。

## 十、测试覆盖

`test-host.mjs` 用真实 http 服务器 + 真实 `ws` 客户端，覆盖：两页面连上、焦点者被选中、ring 只到选中者、关页立刻出表、出错标签、中止静默、子代理静默（会话按真实结构伪造：`header.origin`）、side 会话照常响、`max-tokens` 标成「回复截断」、日志去掉 `session-` 前缀能区分会话、重复投递去重、手机不占席位、问题上报、页面替子代理上报被宿主复核拦下、审批（含重复与子代理）、手机在前台时静默、可见但瞬时失焦不算离开、刚离开的手机收到推送、订阅拦截、两要素（锁屏页面立即出局且事件推手机、失焦仍可见的页面继续拿席位照常响、两台可见桌面后聚焦者当选）、sessionId 校验（`/pending` 空值与超 128 字符 400、`/open` 带空格 400）、以及**冻结页面被心跳剔除**（用暂停读取模拟，约 12 秒）。

`test-client.mjs` 覆盖：连接与 deviceId、连上即上报焦点、看着会话时静默、审批即使看着也响、失焦时通知+音频、通知标题由页面拼会话名（列表里没有的会话只显示标签）、音频被拦如实上报 `suspended`、页面不上报子代理的待处理交互但照常上报 side 会话、断线重连。

角标用例（`test-host.mjs` 末段）：未读从 0 起、每推一条加一、`/read` 带更大的数字不会把计数拨高、`/read` 带 0 清零、`/state` 读到清零后的值。

## 十一、已知限制

- 手机开着 DSH 放桌上，会被当成“人在手机”，桌面因此不响。
- 桌面窗口一直聚焦、人却离开（例如远程桌面挂着），与真人无法区分。
- iOS 后台不保活，App 关掉后只剩推送一条路。
- 角标只在 **iOS 17+ 的主屏 Web App** 上显示，Safari 标签页里没有图标自然也没有角标；Mac 程序坞 Web App 不显示（系统不支持）。
- 读书记录是 DSH 的 `ctx.sessionStatus` 服务在内存里维护的，宿主重启即清零；本插件不接它，角标用自己的 `unreadSessions` 集合。
- Windows 上 Edge 的通知是否弹横幅取决于系统勿扰/横幅设置，插件管不了。
- 审批卡片不渲染的真实原因仍未查明（DSH 客户端侧），目前靠 45 秒兜底推送缓解。

## 十二、待办

1. 复现审批卡片不渲染时，抓 F12 Console 的报错，定位到 DSH 审批组件。
2. 设置页把每条设备和订阅标出可读来源（UA 摘要），现在只有随机 deviceId。
3. `package.json` 仍是 `private: true`，尚未发布 npm。

## 十三、改动记录

### 2026-12-08 在场判定 v0.5.0：平台分治 + 会话级聚焦静默

背景：12-07 白天用户报告"设备没锁屏只失焦也推手机"，一路深挖出三层根因，当晚拍板收口为 v0.5.0（提交 `314fbf7` + `95dc118` + `07540ee` + `4c474c9`）。

**根因链（全部实测定案）**：
1. Edge 遮挡同像锁屏：Chromium 设计文档明文"屏幕锁定时所有窗口一律按 occluded 处理"，focus+visible 对锁屏/最小化/被盖住零区分度 → 通知误推手机。修法：Edge 客户端接入 IdleDetector（授权后上报 `screen`），宿主选举按平台分治（见第六节）。
2. Mac 断链真相：pmset 日志逐条对齐，合盖后约 20–30 秒 Clamshell Sleep 断链（锁屏/合盖本身不断链；DarkWake 窗口内可能存活几分钟）。Mac 维持"链接活着=在场"语义（用户拍板），DarkWake 复活窗口的暂态误占席接受。
3. 双连接占席：同一 Edge 的两个标签页（新旧客户端各一）94ms 内各自重连，旧标签被 `lastVisibleAt` 守卫豁免占席 → 锁屏时手机收不到推送。修法：elect() 按设备只认最新活跃 socket + 删守卫；客户端重连状态机加 attemptId 代际绑定。

**会话级聚焦静默（v3，用户拍板并收窄原铁律）**："聚焦就不打扰"收窄为"聚焦**且正在看的就是这个会话**才不打扰"。桌面：`handleRing` 只在 focused && isViewing 时静默，聚焦看别的会话照常 chime + 系统通知（点开直达）。手机：宿主"手机可见就全跳"收窄为"手机可见且正在看该会话才跳"——投递前向可见手机页发 `viewing` 询问（600ms 应答窗，超时视为不在看，宁多投不漏投），不用缓存上报以免应用内切会话后过期。日志 reason `phone-in-front` 改名 `phone-viewing`。

**多桌面不齐响（用户拍板）**：多台桌面同时在线时只响最近聚焦的一台，其余静默也不推手机兜底。

**顺手删的**：`phone-newer` 判据整条（手机活跃 vs 桌面聚焦两个时间都可能陈旧，误响空设备）；`docs/QUESTION-for-gemini.md`（调研已完成）。

**实测数据集（Mac 五状态）**：开屏聚焦 focus:true/visible:true；锁屏 focus:false/visible:false（1 秒内上报）；全屏别的应用 focus:false/visible:false（与锁屏完全同像——Mac 页面信号无法区分，平台天花板）；合盖同上且 20–30 秒断链；链接断即推手机。iOS 点推送实战：信箱认领 + deeplink-reclaimed 夺回视图全链路通过；iOS 恢复竞态双连接见第七节坑。

**审批通知盲区**：工具升权审批的 approval/asked 是 log-only 审计事件，不派发插件——审批通知在生产环境从未生效（见第七节）。已知限制。

**HMR 连接泄漏**：重组原地替换 client 模块，旧实例闭包存活自动重连，每重组多一条连接（新实例启动时接管并关闭旧遗留连接 + 选举按设备去重双重防护，无害）。

**版本 0.4.0 → 0.5.0。** 测试：宿主 82 / 客户端 36 / 推送 6 / SW 7 全绿。用户拍板维持"链接活着=在场"的 Mac 语义与"多桌面不齐响"。

### 2026-12-07 两要素收敛

用户拍板：在场判定从"活动窗口"改为**两要素**——连接在场 AND 未锁屏。理由：所有设备都会自动锁屏（含 RDP 断开即锁），**锁屏就是完整的离开信号**，不需要再用时间窗口去猜；反之，切到别的窗口时人还在桌前，页面不该出局。

- `index.js`：`activeWindowMinutes` 整个删除（概念、`/config` 路由、`/state` 字段、store 里的遗留值一并清掉）；`elect()` 改为锁屏（`!focused && !visible && lastVisibleAt !== 0`）立即出局，其余按 `lastFocusSeq` 选举，`reason` 返回 `focused` / `unfocused` / `locked` / `no-device`（不再是 `recent` / `idle`）；`phoneInFront()` 简化为只看 `page.visible`；`remindAfterMs` clamp 下限 5 秒；focus 日志同时记 `focused` 与 `visible` 两个边沿。
- `test-host.mjs`：删掉拨钟测"聚焦超窗口出局"的一组，换成锁屏出局、切窗口算在场、两桌面后聚焦者当选三组；新增 `/pending` 与 `/open` 的 sessionId 校验用例。
- `client.js` / `sw.js`：对应两要素上报（本工人未动，lead 改）。
- 已知代价：机器不锁屏只切窗口的"人已走"场景不再推手机——但用户确认所有在役设备都会自动锁屏，此场景实际不存在。

### 2026-12-06 深链四次修复：宿主待取信箱 + 二次纠正（iOS openWindow 丢 URL 为 WebKit 已确认限制）

第三版实机流水终于给出完整因果：三次点击中，后台恢复路径（navigate）**完整走通**——`deeplink-none`（旧实例唤醒）→ `deeplink-waiting` → `deeplink-opened`，`openSession` 无异常；但用户看到的仍是首页。而冷启动路径两次 `deeplink-none`，302 也救不了。

查证（应户主要求先查资料）：

- **WebKit bug 259212（上游确认，meshmonitor issue #4463 因它标记 BLOCKED 关闭）**：iOS 主屏 Web App 上 `clients.openWindow(url)` **忽略传入 URL，一律打开 manifest `start_url`**。"当 App 完全关闭时，Service Worker 没有任何受支持的方法控制 iOS PWA 打开的 URL。" 查询参数、路径参数、302 重定向全部无效——冷启动丢参数是平台限制，非我方代码问题。
- codex 第二意见（subagent_codex）与上述一致，并指出后台路径的 `deeplink-opened` 只证明 openSession 调用成功，不证明视图未被覆盖：DSH 自己的启动恢复 `restoreSelection`（navigation.ts:474-538）等两个列表 ready 后重选上次会话，谁后写谁赢。推荐"持久化待取意图 + 恢复稳定后消费 + 后置条件验证"，明确反对固定延时竞速为主机制。

修复（两者结合）：

- **宿主待取信箱**（解决冷启动）：`POST /api/notify-router/pending {sessionId}` 存（SW 在 notificationclick 的 waitUntil 里先发，带 credentials）；`GET` 原子消费并返回（超 2 分钟视为过期丢弃）；`POST {clear:true}` 清除（URL 直达成功时页面调用，防残留误跳）。
- **二次纠正**（解决恢复覆盖）：openSession 成功后 1.5 秒复查主视图（`retainInfo(id).retainedBy.mainView>0`）：仍在 → `deeplink-confirmed`；被覆盖 → 重调 openSession → `deeplink-reclaimed`；重调也失败 → `deeplink-lost:*`。
- `client.js`：无参启动时先上报 `deeplink-none` 再 GET 信箱；带参启动消费 URL 并清信箱。两条路径共用 `consumeSession`（等列表→openSession→verifyLater）。
- `sw.js`：notificationclick 先 POST 信箱再走原有 focus/navigate/openWindow。
- 测试：host 新增信箱三断言（存取一次消费、clear）；client 新增待取消费、列表就绪后打开、恢复覆盖后 reclaimed、URL 到达清信箱，共四条。

**实机验收（当日 20:21，iPhone 后台点通知）**：流水完整呈现 `pending set → deeplink-waiting → deeplink-opened → deeplink-reclaimed`。reclaimed 的出现直接证实了恢复覆盖的判断——openSession 成功后 1.5 秒复查发现视图已被启动恢复夺走，二次纠正生效，用户确认跳转成功。信箱路径（冷启动）本次未触发（URL 参数已到达，页面走直达路径并清了信箱），留待 App 被杀场景自然验证。

### 2026-12-06 深链五次修复：信箱写入提前到 push 事件（iOS 有时跳过 notificationclick）

验收后又报"不稳定"。流水对比出规律：成功的三轮（12:21/12:24/12:37）都有 `pending set`——notificationclick 被唤醒了；失败的一轮（12:41）`push 201` 之后**什么都没有**——iOS 在 App 挂起时间短时直接把页面带到前台，**根本不唤醒 SW 跑 notificationclick**，信箱是空的，页面也无从认领。同一设备同一天，SW 唤醒与否近似抛硬币。

修复（把写入时机挪到必然发生的时刻）：

- `sw.js` push handler：收到推送（SW 必然被唤醒，通知显示即证明）就先 POST 信箱，不等点击。notificationclick 的 POST 保留（幂等，更新时间戳）。
- `client.js`：新增 `claimPendingOnWake()`——挂起恢复的边界（visibilitychange 变可见、socket 重连时页面可见）主动 GET 信箱认领，3 秒节流，仅手机执行。此前只有页面**加载**（apply）才认领，挂起恢复不重跑 apply，12:41 那次唤醒的旧页面就没人认领。
- 测试：client 新增两条（socket 重连触发认领；认领后列表带上 id 才打开）。桩加 iPhone navigator（Node 26 的 navigator 是 getter-only，用 defineProperty 覆盖）。

至此投递链的每一环都有两条路：参数到达走 URL 直达；没到达走信箱认领（启动时 + 唤醒时）；openSession 后一律 1.5 秒复查防恢复覆盖。

### 2026-12-06 流水降噪：成功路径静默，异常路径留证

排障期的观测点在功能验收后成了噪音：`deeplink-none` 每次页面加载一条（桌面每次刷新都刷）、成功跳转一轮吐 `opened`/`confirmed`/双份 `waiting` 三五条。

- `client.js`：删 `deeplink-none` 上报（排障使命已完成，再怀疑旧缓存时临时加回即可）；`opened`/`confirmed` 静默——视图变化本身就是成功报告，只有异常路径（`reclaimed`/`lost`/`threw`）和等待（`waiting`）上报。
- `index.js`：`/decision` 对 `deeplink-waiting` 按会话 10 秒去重（iOS 双实例时同一次跳转不再记两条 wait）。
- 保留：`pending set/claimed`（冷启动链路证据）、`reclaimed/lost/threw`（异常证据）、`waiting`（首次）、原有全部判定记录。

### 2026-12-06 深链三次修复：iOS 会丢 URL 参数，改走宿主 302

第二版（等列表就绪）部署后 iOS 仍不跳，但这次流水给了决定性证据：**一条 `deeplink-*` 记录都没有**，且 `read` 早于 `ws-open` 两秒、全程无 close/open 对——页面只是被 iOS 从挂起中唤醒到前台，从未发生带参数的导航；冷启动时 `openWindow('/?dshSession=…')` 则被 iOS 主屏 App 按 manifest `start_url` 规范化，**查询参数被丢弃**，页面在 `/` 上启动。我重写时还把"没有参数"的静默 return 留下了，导致无法区分"没参数"和"代码没跑"——这层可观测性缺口是我的失误。

修复两层：

- `index.js`：新增 `GET /api/notify-router/open?session=<id>`，发 **302** 到 `/?dshSession=<id>`。真实 HTTP 重定向 iOS 不会规范化掉，冷启动和后台恢复两条路都成立。
- `sw.js` `targetUrl()`：改为指向这条 open 路由而不是带参数的页面本身。
- `client.js`：恢复 `deeplink-none` 上报（每页加载一条，用于区分"没参数"和"旧缓存"）。
- `test-host.mjs`：新增三条断言（302、location 带 id、无 id 落首页）。

诊断期间的决策记录：第二次实机失败后曾怀疑 `navigate()` 在 iOS 上开新 client 上下文导致新旧页面竞争——后经流水与 opensession-recon 取证否定，真正根因是 `openSession` 同步调用的前置条件（见上一条）加 iOS 的 URL 规范化。

### 2026-12-06 深链二次修复：等会话列表就绪再打开

第一批修完深链后 iOS 实机仍不跳。根因不是 iOS，是**调用时机**：`ctx.uiWorkspace.openSession()` 是同步的，有两个前提在 `apply()` 里几乎必然不满足——①`uiWorkspace` 服务可能还没注册（插件 apply 顺序官方明文不保证，`dsh-client-ui-workspace/src/client/index.ts:141-150`）；②会话列表还没拉到时 `sessions.retain` 直接抛 `unknown session`（`dsh-api-session-controller/src/client/sessions/manager.ts:143-147`）。两个异常都被我第一版的 `try/catch` 吞掉，所以什么都没发生。桌面"有时能跳"是列表有缓存、id 已在 `summaries` 里。

修法照抄 DSH 自己给 liveshare viewer 写的模式（`dsh-experimental-liveshare/src/client/viewer-session.ts:38-66`）：先查 `ctx.sessions.list.getSnapshot().byId[id]`，在就立刻 `openSession`；不在就 `subscribe` 等它出现，出现后**先退订再打开**，防止重入。

- `client.js` `openFromDeepLink()`：改为上述等待逻辑；每一步结果（`opened` / `waiting` / `threw:…`）POST 回 `/decision` 记进流水，下次实机验证直接看 `notify-router.log` 的 `reason: 'deeplink-*'`。
- `test-client.mjs`：深链用例改为三条——已在列表立即打开；不在列表时等 `sessions.set` 带上 id 后才打开；列表再变不重复打开。顺手修了测试桩两处：`window.location.href` 改为 getter（原来 `pageUrl` 改了但 `href` 不跟）；`check()` 对 `actual` 存快照（原来存引用，多条用例共用同一数组时打印失真，第一条曾显示成最后一条的值）。

### 2026-12-06 复盘落地 · 第五批：角标按会话算 + 桌面看过即清

原计划是接官方 `completionUnread`。侦察发现读书记录由 `ctx.sessionStatus` 在**宿主内存**维护，不落盘、重启清零，接过去会让角标在重启后归零，比现状（落盘的 `unread` 整数）还差；而且宿主进程内调 `follow()` 要过 `remoteAccess.allows()` 的会话访问过滤，行为无文档背书。所以改为不接官方服务，解两个真正的问题：

- **角标按会话算。** `store.unread` 整数改为 `store.unreadSessions: string[]` 集合，`unread` 是它的长度。同一会话推三条角标是 1，不再是 3。
- **桌面看过即清。** 桌面页面在 `handleRing` 判"正在看该会话"时本来就会 POST `/decision` 带 `reason:'looking'`；宿主收到后把该会话从 `unreadSessions` 移除。这正是"桌面看过了，手机角标也清"，用的是插件已有的通道，不碰 DSH 内部。
- 手机回前台的 `/read` 仍清整个集合；带数字时只保留最新几条，语义不变。
- 测试：`test-host.mjs` 角标段改为"同会话两条是 1、另一会话是 2、looking 只清单条、read 清全部"，共 12 条断言。
- 版本号 0.2.0 → 0.3.0（五批合并：深链、审批单路径、在场判定、静音上宿主、角标按会话）。

### 2026-12-06 复盘落地 · 第四批：静音上宿主

静音列表原来存在浏览器 `localStorage`，换台设备就没：桌面静音了，手机还推。

- `index.js`：store 新增 `muted: string[]`；`deliver()` 入口查表，静音会话直接 `skip` 并记 `reason:'muted'`；新增 `GET/POST /api/notify-router/mute`；`/state` 带出 `muted`。
- `client.js`：删 `MUTE_KEY` 与本地读写；设置页打开和每次刷新时从宿主拿列表，静音/取消改为 POST 宿主。`handleRing` 不再本地判断静音——宿主在 `deliver` 就拦住了，ring 根本不会发给页面。
- 测试：`test-host.mjs` 新增七条用例（初始为空、静音回显、静音会话不推、skip 原因、取消后恢复、空 id 拒绝）。顺手修了测试桩的路由键：原来按 `path|GET,POST` 整串存，多方法路由用 `post()` 找不到，现在按方法逐个建键。

### 2026-12-06 复盘落地 · 第三批：在场判定

用户拍板："长连接 AND 5 分钟内聚焦过 AND 最近的聚焦设备是它 = 人在这个设备上；不满足就推手机。" `activeWindowMinutes` 维持 5，不加参数、不加输入监听。

- `index.js` `elect()`：去掉 `!page.focused &&` 前提。此前聚焦页面永不衰减，远程桌面挂着、合盖出门、出门没锁屏三种情况桌面都算在场，手机永远收不到推送。撤回的是 commit `97d2a3b` 的免衰减写法。
- `test-host.mjs`：新增六条用例，用 `Date.now` 临时拨钟跨过 1 分钟窗口，验证"刚聚焦持有席位 → 过窗口出局但仍在线 → 空席位时事件推手机、桌面不响 → 重新聚焦拿回席位"。
- 已知并接受的代价：盯着 DSH 看 5 分钟不切窗口也会推手机。误判多就调大 `activeWindowMinutes`，不改模型。

### 2026-12-06 复盘落地 · 第二批：清理与降噪

- **审批只走一条路。** 宿主本来就从 `approval/asked` 会话事件识别审批，页面又从 `pendingInteraction` 上报一遍，两条路靠 5 秒去重合并。宿主和页面总是一起更新，不存在版本错配，双路径只是多一处要维护的地方。现在 `client.js` 的 `watchPending` 只上报 `kind === 'question'`（问题没有会话事件，只能由页面上报），`index.js` 的 `onAttention` 删掉 approval 分支。
- **审批去重 5 秒 → 30 秒。** 流水里出现过同一会话 24 秒内审批响 4 次，都是重复上报。去重键不变，窗口放宽。
- 测试：`test-client.mjs` 新增两条用例（审批类交互不由页面上报；所有 attention 上报都是 question）。`test-host.mjs` 的 attention 用例本来就只用 question，不受影响。
- 文档：README 与 DEVLOG 的设备叙述从"六种访问途径"改为实际三台（本机 / Mac / iPhone）；删 iPad 的 UA 坑和对应待办；`attention` 协议改为 `kind:'question'` 单值；DETAIL 的"静音列表不跨设备"限制先撤，第四批会把它真正解决。

### 2026-12-06 复盘落地 · 第一批：修深链 + 清死文件

**深链其实早就坏了。** 点开推送打开的 `/?dshSession=<id>`，整个 DSH 实现里没有任何代码读它——官方 Web 前端不读 `location.search`、不注册 Service Worker。这个参数是社区插件 `dsh-web-push-notification` 的客户端在 `apply()` 里自己消费的；11-30 那轮会话验证"点开直达"时它还装着，所以通过了。它被卸载后（启动日志 12-01 起每次报 `patch: entry "dsh-web-push-notification" not found`），链接就落空了。用户感觉"有时能跳"，是 iOS 恢复 Web App 时还原了上次会话视图，恰好与推送目标重合。

- `client.js`：新增 `openFromDeepLink()`，读 `dshSession` → `replaceState` 清参数 → `ctx.uiWorkspace.openSession()`。
- `sw.js`：改掉"DSH's client already understands `?dshSession`"这条错误注释，写明消费方在本插件。
- `test-client.mjs`：新增两条用例守住深链（打开目标会话、参数被清成 `/`）。
- profile 清理（工作区外）：删 `cordis.patch.yml` 第 499–508 行那段悬空的 `dsh-web-push-notification` 配置（10 行，备份在 `cordis.patch.yml.bak-notify-router-20261206`）；删死文件 `dsh-notify.json`（Windows Toast 插件残留，该插件从未装过浏览器端）和 `web-push/state.json`（上面那个插件的 VAPID 与订阅）。

### 2026-12-06 未读角标

用户要“和微信一样”的图标红角标，能看出有几条没看。本次改动：

- `index.js`：`pushAll` 每推一条 `store.unread` 加一并落盘，payload 带 `unread`；新增 `POST /api/notify-router/read`，手机页面回前台时清零，带数字时只降不升；`/state` 暴露 `unread`。
- `sw.js`：push handler 收到 `unread` 后调 `self.navigator.setAppBadge(n)`；点开通知调 `clearAppBadge()`。只在 iOS 17+ 主屏 Web App 上可见。
- `client.js`：手机页面在 focus / visibilitychange 变为可见、以及 socket 连上时页面可见，调 `clearAppBadge()` 并 `POST /read`；两秒内去重。设置页显示当前未读角标数。
- 测试：`test-host.mjs` 新增 7 条角标断言，全套 49 条通过。
- 版本号 0.1.0 → 0.2.0。
- 实机验收（iPhone 主屏 Web App）：三条递增推送后图标显示 3，点开 App 后角标消失。

**踩坑（第一版实机不显示，排查了半天才找到）**：第一版把调用写成了 `self.registration.setAppBadge?.(unread)`。Badging API 按规范只定义在 `Navigator` / `WorkerNavigator` 上，`ServiceWorkerRegistration` 上根本没有这个方法；可选链 `?.` 让这一行在 `undefined` 上静默跳过，`try/catch` 也抓不到任何东西——表现就是「通知正常到、角标永远不出现、零报错」。正确写法是 WebKit 官方示例的 `self.navigator.setAppBadge(n)`，并且不要用 `?.`，让错误能暴露到 `console.error`。
另一个坑：改完 `sw.js` 后 iPhone 不会自动换新 Service Worker，必须在 DSH App 里**彻底关掉再重开一次**（页面加载时触发 `registration.update()`，新 SW 等旧的退出才激活）；没走这一步就重测，跑的还是旧 SW。

### 2026-12-01 子代理误提醒修复

用户反馈“subagent 的都在提醒”。根因见第七节新增的坑：宿主侧子代理过滤读错字段位置，从未生效。本次改动：

- `index.js`：子代理判法改为 `session.header.origin === 'subagent'`，检查提到 `session/event` 处理器顶部；`onAttention` 用 `ctx.sessions.get(id).header.origin` 复核（`inject` 增加 `sessions`）；`shortId` 去掉 `session-` 前缀；通知标题只发事件标签，`max-tokens` 回合标「回复截断」；默认活动窗口 15 → 5 分钟。
- `client.js`：ring 标题用 `titleOf` 拼会话名；子代理过滤改认 `origin`；`attention` 不再带 `title`；设置页 ping 文案改“四秒”。
- 测试：`test-host.mjs` 会话按真实 `Session` 结构伪造，新增 side 会话、max-tokens、日志可区分、attention 子代理复核四组用例；`test-client.mjs` 新增标题拼接、未知会话只显示标签、attention 过滤三组用例。
- `cordis.patch.yml` 默认窗口改 5。
- 未改：审批 45 秒强制催办仍绕过手机前台静默（与“聚焦就不打扰、审批也不例外”存在张力，等用户拍板）。
