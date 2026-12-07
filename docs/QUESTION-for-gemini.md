# 问题：Web 插件如何判断"用户正在操作页面"（Mac Safari 场景）

## 背景

我有一个浏览器端插件，跑在一个自托管的 Web 应用（React SPA）里，浏览器包括 Windows Edge、macOS Safari、iOS Safari 主屏 PWA。插件的作用是**通知路由**：当 AI 回复完成时，判断"用户现在在哪台设备前"，把提醒发到那台设备——人在电脑前就电脑响，人不在就推送到手机。

判定"人在哪台设备前"的现有逻辑是三要素：
1. **长连接存活**：每个页面保持一条 WebSocket，服务端 4 秒 ping、两次没回就剔除。这是传输层心跳，由浏览器内核自动应答，与页面 JS 无关。
2. **页面是否聚焦**（`document.hasFocus()`）：桌面端用这个判断窗口是否在最前。
3. **最近一次聚焦事件距今的时间**：5 分钟窗口，超过就认为人离开了。

## 遇到的问题

**用户一直在页面里操作——打字、点击按钮、滚动对话——但 7 分钟没有切换窗口。**

这时 `hasFocus()` 一直是 true，`visibilityState` 一直是 visible，没有任何 focus/blur/visibilitychange 事件触发，"最近聚焦时间"停在 7 分钟前，5 分钟窗口一过被判"人不在"，通知推到了手机。**而人明明就在电脑前操作。**

## 已排除的方案（都有实证，不用重新讨论）

| 方案 | 为什么不行 |
|---|---|
| `IdleDetector` API | 仅 Chromium 有。Apple 立场性拒绝（WebKit features.json 标 "Not Considering"），Safari 永远不会有。Edge 端可以用，Mac/iOS 不行 |
| 页面挂 `keydown`/`mousedown`/`mousemove` 监听 | 用户明确拒绝，认为这是设备级监控，侵入性太强 |
| 页面可见时周期发心跳刷新时间戳 | 用户明确拒绝，理由是"已经有长连接判活了，再加心跳不合理" |
| Screen Wake Lock 的 release 事件 | 释放原因太多（切标签、低电量、系统策略），不是"人离开"信号 |
| `visibilitychange` 细分 | 没有 hiddenReason，切标签和锁屏不可区分 |
| 定时器被节流反推后台 | 实现细节，不是稳定 API |
| Media Session / AudioContext.state / 电池 / 多显示器 | 全是环境信息，没有一个是"人在操作" |

## 已确认的边界事实

- Web 平台**没有任何标准 API 能检测"人在看"**。可见性、焦点、空闲三个官方信号测的全是输入/焦点状态。
- 所有主流 IM（Slack/Teams/Discord）判断"人在"都依赖"用户输入"这一族信号，只是 native 端下沉到 OS 层空闲 API，Web 页面拿不到。
- Slack 官方 API 把 `online`（有连接）和 `active`（有活动）拆成两个独立字段——连接活着不代表人在。

## 我想问的

**在 macOS Safari 上，不挂全局键鼠监听、不发周期心跳、没有 IdleDetector，有没有办法知道"用户刚才还在操作这个页面"？**

我目前想到但没把握的几个方向，请逐一评估可行性、侵入性、Safari 支持情况：

1. **`scroll` 事件**挂在应用的对话容器上（不是 window）——人在阅读/操作必然滚动。它算"键鼠监听"吗？侵入性和 `visibilitychange` 比如何？
2. **`input`/`change` 事件**挂在应用的输入框上——人在打字必然触发。
3. **`click`/`pointerdown`** 只挂在应用的交互元素上（按钮、链接），不挂 window。
4. **`MutationObserver`** 监听应用对话区的 DOM 变化——用户操作导致 UI 变化导致 mutation，插件一个输入监听器都不挂，只观察 DOM。
5. **`navigator.userActivation`**（User Activation API）——用户交互后一段时间内为 true，Safari 支持吗？能当活跃信号吗？
6. **应用层事件**：插件能监听到"用户发送了消息"这个事件——这是最强的"人在"信号，但只在发消息瞬间刷新，中间读长回复的几分钟还是空白。
7. 还有我没想到了吗？

**用户的边界**："页面级信号（`visibilitychange` 这类）可以接受；设备级监控（window 上的 keydown/mousemove）不行。" 请在这个边界内给方案，并明确每条落在边界的哪一侧。

如果所有方案都不行，请直说——那我就接受现状，把 Safari 端的时间窗口调大到 15–20 分钟作为缓解。
