# Changelog

## 0.6.3

### Fix: 模型额度/限流（上游 429）静默无回复 — 错误透传到飞书（GH #19）

上游返回 `429 AccountQuotaExceeded`（周额度耗尽）时，`agent/error` 处理器只写了一条 `logger.warn`，飞书 DM 表现为「发了消息没回复」：用户无法区分桥挂了、模型挂了还是额度耗尽，本次事故靠人工翻 `web.out.log` 才定位。现在这类失败会**透传成一条中文提示**到对应会话。

- **新增 `agent-error-notice`（application 层）**：识别 `429` / `AccountQuotaExceeded` / `insufficient_quota` / `quota` / `rate limit` / `RESOURCE_EXHAUSTED` 等，区分「额度耗尽」与「限流」两类；从上游文案里提取重置时间（`reset at 2026-11-23 00:00:00 +0800 CST`、`retry after 3 hours`、`2 小时后重置`），格式化后经 **outbox（`kind:"notify"`）** 回投，享受 outbox 的 at-least-once 与分航道保证。
- **每会话 10 分钟冷却**：额度长时间耗尽时同一条提示不会刷屏（`cooldownMs` 可注入，测试用假时钟）。
- **silent-turn 通用提示让位**：`turn/end` 的「本轮没有产出回复」提示在该窗口内不再叠发，用户只会看到一条准确的原因；同时它也复用同一冷却窗口，避免每条入站消息都催一次。
- **adapter 保持无策略**：`agent/error` 只把**非图片类**失败交给桥（新增 `onAgentError` 注入点），分类与投递全在 application 层；图片不支持仍走原有「标记会话 + 纯文本重试」路径，不会误报为额度问题。通知钩子抛错/投递失败都被吞掉并记日志，绝不影响原有错误处理。
- 回归测试：新增 `test/unit/application/agent-error-notice.test.ts`（13 例：分类、重置时间提取、抑制图片误报、冷却窗口、异常通道不炸）与 3 例 adapter 透传测试。

## 0.6.2

### Fix: 空闲回收后 resume 的 agent id 不变 → 未重挂 session/event 订阅 → 飞书侧静默无回复 (GH #18)

DSH 的 `Agent.id` 恒等于 `sessionId`，空闲回收后 `resume()` 复用同一 id。原 `conversation-manager` 用 `agentId` 判断是否需要重挂订阅，`prevAgentId === agent.agentId` 恒成立，导致回收后不再 `onEvent`，之后所有 `assistant/message`/`turn/end` 全部丢失：Agent 正常回答、outbox 无信封、飞书静默。

- **改用 AgentHandle 实例身份判断**：`hooksHandle` 现保存 handle 实例而非 agentId，用 `prevAgent !== agent` 判断重挂，覆盖 idle sweep 与 cap 驱逐两条路径。
- 回归测试：新增 `manager GH #18: idle recycle keeps agentId (real DSH) but must still re-attach the event subscription`，用「agentId 稳定、handle 每次新建」的假后端精确复现真实 DSH 语义。

## 0.6.1

### Fix: 桌面端打开同一会话后飞书侧 resume 撞写句柄 → 静默新建会话、上下文丢失 (GH #16)

DSH 会话持久化是单写者模型：桌面端 GUI 打开飞书桥接的那个会话后持有了该 sessionId 的写句柄；飞书再收到消息时，`ensureAgent()` 先 `releaseLiveSession()` 再 `agents.resume()` 必然撞上 `SessionAlreadyOwnedError`（"already owned by an active write handle"），遂静默退回 `create` 铸出一个全新 nonce 会话，`activeSessionId` 被替换，用户侧上下文断裂。

- **新增 `adoptLive()` 接管路径**：resume 失败时，先在**进程级** `ctx.agents.get(id) / list()` 中查找同 sessionId 的 live agent。找到即以「共享句柄」的方式接管（同一会话、同一 agent），不再新建会话，`activeSessionId` 保持不变。
- **接管句柄不归桥接销毁**：接管得到的 handle 其 `dispose()` 为 no-op —— 桥接销毁 / `/new` 轮换 / 空闲回收都**不会**连带拆掉桌面端打开的会话；只有桥接自己创建的 agent 才会被销毁。
- 覆盖 `activeSessionId` 恢复路径与显式 `/resume` 路径；只有确实找不到 live agent 时才回退到新建会话（并保留 warn 日志）。
- 回归测试：新增 `adapter: adopts a live session owned elsewhere instead of minting fresh (GH #16)`，用「不可被强制驱逐的 foreign live agent」精确建模 GUI 独占写句柄的场景。

## 0.6.0

### Feature: 设置页与插件详情页复用统一控制台 & 移除侧边栏图标

- **干掉左侧侧栏图标**：移除 `sidebar.footer.action` 挂载点，彻底避免与其它插件（如 `dsh-cost-meter`）在侧栏底部争抢槽位、变形和挤占空间的问题。
- **设置页与插件详情页统一控制台**：
  - 注入 `settings.section`（DSH 设置面板 -> `Lark / 飞书`）以及 `plugins.bundle.config` / `plugins.row.config`（插件详情与行配置），100% 界面与功能复用，零冗余。
  - 控制台全面升级：四维监控卡片（长连接状态、零丢失 Outbox 队列、入站 WAL 补发、活跃会话数）、一键扫码配置（带 QR 码平滑刷新）、实时运行时策略热调整（群聊免 @ 策略、智能体 Preset、权限模式、入站自动补发开关）、常用斜杠命令速查、操作反馈 Toast、全功能 Web 操作接口（`/plugins/lark-link/action` 与 `/plugins/lark-link/status`）。
- **全新品牌 Logo 与图标系统**：
  - 原创设计并绘制了 `dsh-lark-link` 官方矢量 SVG 图标（`assets/icon.svg`、`icon.svg`、`assets/logo.svg`），融合飞书/Lark 展翅青羽与 DeepSeek 智能神经桥接光环。
  - 配置 `package.json` 的 `"icon"` 属性与 `"./icon"`、`"./icon.svg"` 导出，在 DSH Web GUI 控制台与设置面板中原生矢量高保真渲染。

### Fix: 入站 WAL 记录全生命周期压实与防复活修复

- 修复了此前 `persistAll()` 仅追加 `seg-*.jsonl` 未清理旧分片，导致被 `remove()` 或 `prune()` 丢弃的卡住请求在重启/重载时被旧分片重新加载（resurrection）的深层隐患。现在 `persistAll()` 实现原子快照写入并自动清理旧分片。

### Fix: 跨平台与 Windows 兼容性修复

- 修复 `tempDir` 在 Windows 环境下因硬编码 `/tmp` 导致 `ENOENT` 的问题，统一回退至 `node:os` 的 `tmpdir()`。
- 修复 Windows NTFS 文件系统缺乏 POSIX 0600 mode 校验报错。
- 修复 `paths.test.ts` 跨盘符路径断言。

### Security: 四级脱敏与 UTF-8 安全字节截断

- 吸取 `dsh-lark-bridge` 的工程实践，全面增强 `redactSecrets`，覆盖 Bearer Token、sk- 模型提供商密钥、app_secret/encrypt_key 赋值、飞书 t-/u- 凭证等全方位敏感数据脱敏。
- 新增 `boundedUtf8String` 字节预算安全截断，防止分割多字节字符或代理对引起乱码或飞书消息卡片报错。

**Full Changelog**: https://github.com/amlyczz/dsh-lark-link/compare/v0.5.6...v0.6.0

## 0.5.6

### Fix: 同一条 assistant 回复被投递两次 — 订阅泄漏 + 幂等键失效 (GH #15)

飞书侧同一条回复收到两遍（间隔 1–2ms），outbox 里同文本出现两个仅 `dedupeKey` 毫秒时间戳不同的信封。两个独立根因，全部修复：

- **`session/event` 订阅泄漏**：dsh-adapter 的 `disposers` 是普通 Map，`agent/error` 的退订函数会**覆盖**先注册的 `session/event` 退订函数。于是 `dispose()` / `rotateKey()` / `releaseLiveSession()` / `disposeIdle()` 只卸掉了 `agent/error`，而 `session/event` 监听注册在长生命周期插件 ctx 上、不随 agent 销毁——同一会话的 agent 一旦重建（resume / rotate / 空闲回收 / 桥重载），同一 sessionId 上就有多个 live 订阅，事件转发链对同一条 `assistant/message` 调用多次 `outbox.enqueue`。现在两个退订函数**组合成一条**再注册，任何销毁路径都完整退订。
- **assistant 路径幂等键失效**：`dedupeKey` 含 `Date.now()`，每次入队必然不同，outbox 幂等对该路径完全失效（反向风险：长度相同 + 同毫秒的两条不同回复会被误去重）。现在 `assistant/message` 事件透传 DSH 的稳定 `AssistantMessage.id`，幂等键改为 `:assistant:msg:<messageId>`（messageId 缺失时才回落旧键）；turn/end rescue 增加 `rescueIssued` 前置守卫，并发的重复 turn/end 不再双发。

### Feature: 入站请求补发开关 + WAL 记录全生命周期治理 (GH #14)

- **启动自动补发可关**：新增 `replay` 配置组 `{ auto, retentionMinutes, maxAttempts }`（默认 `auto: true` 保持零丢失现状），支持 `/lark-config replay.auto=false` 热改、插件 config `replay.auto`、环境变量 `DSH_LARK_AUTO_REPLAY=0` 三种入口。关闭后待补发请求留在 WAL，随时 `/lark replay` 手动触发。
- **`/lark replay` 子命令**：`replay`（立即补发，启动自动补发与手动触发走同一条代码路径）、`replay list`（查看 WAL 记录：状态/次数/文本）、`replay drop <messageId>`（丢弃卡住的记录）、`replay auto on|off`（切换开关）。
- **消灭 WAL 记录“永久滞留”**：修复前 `state=accepted`、次数未达上限但已超 30 分钟窗口的记录**既不重放也不清理**，`/status` 也不统计。现在不变量为“每条记录要么可重放、要么终态 failed”：`prune()` 会把超窗/耗尽的记录标记为 `failed`（带 `failedAt`，在 `/status` 补发失败计数与 `replay list` 中可见），failed 记录保留 7 天后清理；`delivered` 记录仍按重放窗口清理。
- **补发参数可配**：`replay.retentionMinutes` / `replay.maxAttempts` 在插件加载时生效（默认 30 / 2），不再写死。

**Full Changelog**: https://github.com/amlyczz/dsh-lark-link/compare/v0.5.5...v0.5.6

## 0.5.5

### Feature: setup 持久化 user_info 并申请用户基本信息权限 (GH #12)

`/lark setup` 注册时 `registerApp` 已请求并返回扫码者的 `user_info`（`open_id` + `tenant_brand`），此前只用来判断 feishu/lark 域，其余字段被丢弃；且应用缺少通讯录字段权限，配套插件无法把 `open_id` 解析成姓名/头像。

- **持久化 `userInfo`**：setup 成功后写入凭据 blob（`{appId, appSecret, domain, userInfo}`）；无 `user_info` 或全空载荷**不写该键**，手动 `DSH_LARK_APP_ID/SECRET` 通道与历史 blob 形状不变。
- **`parseCredentials` 透传 `userInfo`**：该函数逐字段重建对象，不显式拷贝会在每次读取时静默丢失。
- **`SETUP_SCOPES` 增加 `contact:user.base:readonly`**：否则 `contact/v3/users/:open_id` 虽 HTTP 200 `code=0`，`name`/`en_name` 会被字段级权限滤成 `undefined`。
- **类型补全**：`RegisterAppFn.user_info` 从仅 `tenant_brand` 放宽为 `LarkUserInfo`（`open_id` + `tenant_brand`），与 SDK 声明一致。
- **消费路径**：`resolveCredentials(store, ref)` → `userInfo.open_id` → `contact/v3/users/:open_id?user_id_type=open_id` 取姓名/头像，无需用户先发消息。

Closes #12

**Full Changelog**: https://github.com/amlyczz/dsh-lark-link/compare/v0.5.4...v0.5.5

## 0.5.4

### Fix: 默认 agentPreset `code` 不是 DSH preset id — 开箱即坏 (GH #11)

DSH 内置 agent-presets roster 是 `standard | ptc | minimal | cordis`，**没有 `code`**。此前默认值、UI roster、文档注释都写了 `code`，且别名映射方向写反（把合法的 `ptc` 改写成非法的 `code`），导致未显式覆盖 `agentPreset` 的会话创建 agent 时直接抛错，飞书侧收不到任何回复。

- **默认值**：`DEFAULT_CONFIG.agentPreset` 从 `"code"` 改为 `"ptc"`（DSH 真实 id）。
- **别名映射方向修正**：`code → ptc`（此前是 `ptc → code`，恰好把合法值改坏）。旧配置 / 会话 override / 历史 session log 里存的 `code` 在**使用点**统一经 `normalizeAgentPreset()` 归一，创建 agent、preset mount、`/mode`、`/lark-config agentPreset=` 全路径生效。
- **UI roster**：`AGENT_PRESETS` / 内存后端 `SHIPPED_PRESETS` 的 PTC 行 `id: "code"` → `"ptc"`（label「PTC 模式」不变）。
- **`/mode` 兼容与诊断**：`/mode code` 按 `ptc` 处理；若 live roster 可用而当前配置 id 不在其中，会提示可用列表（此前用户按报错里的 `available: … ptc …` 填 `ptc` 仍会失败）。
- **未知 preset 警告**：创建 agent 时若 `agentPresets.list()` 可用且解析后的 id 不在 roster，记 warning，便于 DSH 调整 roster 后尽早发现。
- **文档与测试**：README 默认值/roster 说明更新；新增 `normalizeAgentPreset` 与 create/resume 归一的回归测试，不再把 `"code"` 固化成 DSH 期望值。

**Full Changelog**: https://github.com/amlyczz/dsh-lark-link/compare/v0.5.3...v0.5.4

## 0.5.2

### Fix: agent 完成但飞书无回复 — 事件丢失兜底、补发可救回、失败可见 (GH #9)
- **turn/end 兜底投递（rescue）**：此前 `delivered` 只依赖 `assistant/message → outbox.enqueue` 这一条路径——桥进程在工具调用期间重载、订阅竞态或 enqueue 异常时，agent 轮次已完成但 outbox 无任何消息，飞书侧静默无回复。现在 dsh-adapter 会记住本轮最终 assistant 文本并附加在 `turn/end` 事件上（`finalText`）；event-forwarder 在本轮没有任何 durable 投递时于 turn/end 一次性把最终回复送入 durable outbox，并作为**第二条独立的 delivered 确认路径**回调 `onDelivered`。空输出 / `No response.` 不会误触发，已投递的轮次不会重复发送。
- **启动补发先查会话日志（replay-salvage）**：WAL 记录重放不再盲目重新调用 agent（重放会整个重跑安装/长任务、烧 token）。启动重放前先检查该会话持久化日志中、请求接受时间**之后**的最终 assistant 输出——存在则直接从日志补投回复并标记 delivered（幂等 dedupe key `wal-salvage:<messageId>`），无可用输出才回落到重新分发。
- **补发耗尽后标记 `failed`（不再伪装 accepted）**：重放次数达到上限的 WAL 记录现在转为终态 `failed` 并持久化；`/status`、状态详情与 Web 面板新增 `补发失败`/`入站补发失败`（`inboundFailed`）计数——`inboundPending=0` 不再掩盖「已耗尽重放次数但仍未回答」的记录。事后救回（delivered）仍优先于 failed。
- **事件订阅时序回归护栏**：新增回归测试固化 conversation-manager 的不变量——`agent.onEvent()` 必须在任何 `followup()` 之前绑定，保证 turn 内同步发出的事件（含 followup 内首个事件）不会因订阅时序丢失。

## 0.5.0

### Feature: 飞书实时任务看板与目标驱动闭环系统 (Task & Goal Dashboard)
- **任务实时看板卡片 (`buildTaskBoardCard`)**：
  - 呈现目标横幅、状态徽标（`active` / `paused` / `blocked` / `completed`）、实时进度条（如 `[████████░░░░░░░░] 50% (2/4)`）；
  - 三态任务清单（待处理 `[ ]`、执行中 `[-]`、已完成 `[x]`）及当前步骤高亮；
  - 超过 5 项自动折叠，支持原位点击「展开/折叠」无缝切换；
  - 支持直接在卡片上操作「⏸️ 暂停」、「▶️ 恢复」、「⏹️ 终止」。
- **目标控制台与向导卡片 (`buildGoalControlCard` / `buildGoalSetupCard`)**：
  - 升级 `/goal` 为一级桥命令；
  - 提供 Bugfix（缺陷修复）、Feature Dev（功能开发）、Refactor（架构重构）三大预设模板，一键武装启动；
  - 支持 `/goal status`、`/goal pause`、`/goal resume`、`/goal cancel`。
- **Plan 规划评审卡片 (`buildPlanReviewCard`)**：
  - 结构化展示 Agent 拟定的 Markdown 执行计划；
  - 底部集成 4 种分支决策交互按钮（「🚀 立即执行」、「✏️ 修订规划」、「🔄 调整目标」、「❌ 取消规划」）。
- **Session 恢复就绪态势卡片 (`buildSessionResumedCard`)**：
  - `/resume` 恢复历史会话后自动汇总未完成任务清单；
  - 提供「▶️ 重新武装 Goal (Re-arm)」快捷动作，实现会话中断与恢复的全流程闭环。
- **防抖合并更新引擎 (`TaskCardSyncer`)**：
  - 内置 1500ms Trailing-Edge 防抖合并机制；
  - 严格单向递增 `sequence` 控制与原位 `updateCard` 刷新，杜绝任务变更频繁刷屏。

### Fix: CardKit 2.0 流式打字机频控加固与单卡打印修复
- **OpenAPI 频控解耦**：彻底分离前端打字机渲染频率（`printFrequencyMs`）与服务端 OpenAPI REST 推送频率（`minPushIntervalMs: 800ms`），杜绝飞书 `code: 230020, msg: 'This operation triggers the frequency limit, ext=chat rate limit'` 报错。
- **单卡流式输出保障**：修复网络抖动或频控重试时 Handle 误被 Dispose 进而导致每个 chunk 重复创建并发送新卡片的问题；增加 `inFlight` 互斥锁与指数退避（Backoff），确保单轮输出 100% 在同一张卡片内打字机渲染并定稿。

## 0.4.1


### Fix: 流式卡片 400 修复 + 降级兜底吞消息修复
- **CardKit 2.0 请求体规范修复**：移除 `config` 内非法的 `summary` 字段，显式补充 `update_multi: true`，`markdown` 元素内容为空时增加空格占位，解决飞书 API 报错 400 的问题。
- **流式失败/disposed 时消息静默吞没修复**：此前当流式卡片创建失败（disposed）后，`finalize()` 返回空字符串而未抛出异常，导致 `event-forwarder` 误以为投递成功直接退出、未落入 durable outbox 造成最终回复丢失。现保证流式卡片创建失败或 disposed 时，`event-forwarder` 100% 无缝回退至 durable outbox 发送完整回复。

### Fix: 群聊 @机器人 命令识别与 Prompt 清理
- **群聊命令识别**：支持过滤群聊中用户 `@机器人`（包括 `<at>` 标签与 `@_user_1` 占位符）前缀，使 `/help`、`/status`、`/mode`、`/new`、`/workspace`、`/lark-config` 等所有命令在群聊艾特场景下均可正常触发执行。
- **Agent Prompt 清理**：入站群聊消息在转发给 Agent 前自动剥离前导 `@` 标识，避免 Agent 模型混淆。

## 0.4.0

### Follow-up fixes (发布前自测反馈)

- **dsh 重启后飞书发消息「新建会话」→ 现在续接同一会话**：重启后会话 id 不再随机漂移。每个会话的 `activeSessionId` 持久化到 `conversation-overrides.json`；`ensureAgent` 在创建前先 `agents.resume(activeSessionId)` 续接（create 撞「already exists」时同样回退 resume），只有 resume 失败（会话被清理）才新建。之前 `runNonce` 每次启动随机 → 重启后同一条消息必开新会话行，对话上下文全部丢失。
- **`/stop` 后再对话「新起一轮会话」→ 现在同一会话继续**：`/stop` 只取消当前 turn（`conversations.stop(key)`），不再 rotate/dispose 会话，也不清 `activeSessionId`；silent 恢复逻辑显式排除 `aborted`（用户主动取消 ≠ 卡死），下一条消息继续原会话上下文。
- **图片：模型找不到图片（双根因）**
  1. `ctx.get("attachments")` 在插件加载时被**一次性快照**——DSH 附件服务若晚于插件挂载（Cordis 加载顺序），永远是 `undefined`，`imageRef` 从不生成，ImageBlock 从不入 content，模型对图片一无所知。改为 **live getter**（`attachmentsRef`，违反的正是 bridge-context 自己头部声明的 GETTER 原则）。
  2. 即使无 imageRef / 非视觉模型，图片也不再**静默消失**：本地保存路径折入文本（`[用户发送了图片，已保存到本地: …]`），模型可用工具读取；post 富文本内嵌的 `{tag:"img"}` 图片现在逐个提取下载（之前只提 text_run 文字，图全丢）。图片文件名改用 `imageKey` 后缀（确定性、多图不碰撞）。
- **入站附件改存系统临时目录 + TTL 自动清理（默认 7 天）**：图片/文件此前永久累积在 `~/.dsh/lark-link/inbound/media/`（状态目录）。现在默认落 `os.tmpdir()` 下的 `dsh-lark-link/inbound/`（Linux/macOS/Windows 各自的系统临时目录，OS 亦可随时回收），新增 `attachments.retentionHours`（**默认 168h = 7 天**，`/lark-config attachments.retentionHours=48` 热改生效；0 = 永久保留）与 `attachments.dir`（自定义根目录，重启生效）。启动即清扫一次（清掉上次运行遗留）+ 每小时按 mtime 清扫过期文件。旧目录 `~/.dsh/lark-link/inbound/`（484K）已不再写入，可手动删除。**跨平台加固**：① 落盘文件名统一 `sanitizeAttachmentName`（Windows 保留字符 `<>:"/\\|?*`、控制字符、尾点/尾空格全部替换，中文保留）——macOS 截图名里的 `:` 不再产生 Windows 非法文件名；② 清扫删除带 `force + maxRetries`（Windows 上文件被占用时 EBUSY/EPERM 短暂重试，下次清扫兜底）；③ 全程 `node:path` join + 现有 `isAbsoluteAny`/`relative` 判定（round-1 GH #7 已覆盖 UNC/盘符路径），无硬编码分隔符。
- **非视觉模型发图报错「本轮运行失败 UNSUPPORTED_CONTENT」（qwen3.8-27b / DeepSeek 等）**：
  1. **正则漏匹配 DeepSeek**：DeepSeek 抛出 `The DeepSeek chat-completions adapter does not support image content.`（含 `content` 而非 `input`），旧正则仅匹配 `image input` 导致 DeepSeek 报错未被捕获。现提取 `isImageUnsupportedError` 全面匹配 DeepSeek、pi-ai（qwen/glm 等）、`UNSUPPORTED_CONTENT`、`unsupported_content_type` 等各类非视觉模型报错。
  2. **`agent/error` 中同步 `followup()` 导致重试死锁未唤醒**：在 `dsh-agent-loop` 中，`throwError()` 触发 `agent/error` 时 agent 仍处在 `"running"` phase 且未 abort，此时同步调用 `followup(retry)` 虽把消息放入 `inbox.nextTurn`，但 `wakeDriver(false)` 因非 idle 且非 abort 不会置 `wakeRequested = true`。随后 turn 抛错结束，`kick()` finally 看到 `wakeRequested === false` 遂直接进入 idle，重试消息永久卡在 inbox 不被执行。现改为 `await agent.whenIdle()` 停稳后再 `followup(retry)`，正确唤醒新一轮纯文本执行（带本地落盘图片路径），用户正常获得回复。
  3. **双重记忆与切模型重置**：同时按会话 (`imageUnsupportedKeys`) 与模型 (`imageUnsupportedModels`) 记忆非视觉属性；后续发图直接走纯文本落盘路径（避免每张图都走一遍报错重试）；使用 `/model` 切换模型时自动清除会话标记，切回视觉模型时可恢复 ImageBlock。
- **流式卡片：create 请求体多包一层 `data` 导致 API 拒绝**。官方 `POST /cardkit/v1/cards` 请求体是**扁平**的 `{type:"card_json", data:"<字符串化卡片JSON>"}`（已核对官方文档请求体示例），此前实现包成 `{data:{type,data}}` 必然 4xx → 卡片永远出不来。另新增**一次性失败提示**：卡片创建失败时在聊天里说明原因（缺 CardKit 权限/客户端过旧等），不再静默回退普通消息（内容本来就不丢，现在原因可见）。
- **/resume 选择卡片可用性 + 友好化**：
  - 修按钮点击 bug：lark-link 会话 id 满是冒号，卡片回调按**第一个冒号**切 op，`resume:lark-link:dm:…` 被截成 `dm:…` → 永远「未找到会话」。按钮 op 现在传 **URI 编码**的 id，匹配侧解码并保留原始/前缀/后缀三种兜底。
  - 卡片重做：相对时间（`5 分钟前`/`3 天前`）、preset 徽标、**当前会话列为禁用行**（无编号）、序号只数可恢复行（`/resume <n>` 与卡片编号严格一致）、空态与「新起会话/切工作区」提示、恢复成功回执显示会话起始时间。

### Feature: Feishu-side `/resume` — pick up historical sessions of the current workspace

- `/resume`（无参数）渲染当前会话工作区的历史会话卡片（时间 + 模式 + 可点按钮）；`/resume <序号|id前缀>`（或点按钮）恢复该会话。
- 列表双通道：优先 `sessionPersistence` 服务头（精确 cwd 过滤、排除 subagent 子会话、带存储 preset），服务不可用时回退文件扫描（`<DSH_HOME>/sessions/<projectKey(cwd)>`，`projectKey` 编码逐字移植自 dsh-session-persistence-jsonl）。
- 恢复走 DSH 官方 `agents.resume({resumeSessionId})`（factory 内部 `sessionPersistence.prepare`），setup 组装复用 ensureAgent 全链路，并**用会话存储的 preset** 重组（与 GUI resume 的 preset-unchanged 断言一致）。旧 agent rotate 式 detach（不 dispose，GUI 会话行与日志保留）。
- 新增 `DshSessionBackend.resumeAgent`（memory 后端同步实现），`/resume` 注册为 Tier-1 桥命令（优先于 DSH 自带 /resume 的文本回复）。

### Fix: `/lark-config streaming.enabled=true` 报「不可热改」+ 流式管线从未接线

- **根因 1**：`/lark-config` 只匹配白名单**顶级键**，点路径 `streaming.enabled` 永远进不去 —— 新增 `buildHotReloadPatch()` 解析点路径为嵌套 patch（未知子键/超深层级显式报错）。
- **根因 2**：即使热改成功，`streamFor().ensureStream` 是返回 `undefined` 的桩，且 `cardkit-stream.ts` 的载荷与官方 CardKit v1 API 不符（无 receive/deliver、缺 element_id、sequence 语义错误）。
- **修复**：`cardkit-stream.ts` 按官方文档重写 —— `POST /cardkit/v1/cards` 建实体（`config.streaming_mode` + `element_id`）→ `im/v1/messages` 以 `{"type":"card","data":{"card_id"}}` 投递（实体仅可发一次）→ `PUT /cards/:id/elements/:element_id/content` 全量文本打字机 → finalize 先 `PATCH …/settings` 关流再 `PUT /cards/:id` 定稿（失败 re-throw 落回 outbox，内容不丢）；`sequence` 同卡严格递增。lark 客户端新增 5 个 cardkit 方法（经 `sdkClient.request`），index.ts 按会话缓存 handle（同轮复用，disposed 后换新）。

### Fix: Windows 绝对路径被 `/workspace` 与文件工具全量拒绝 (GH #7)

- **根因**：`startsWith("/")` 判绝对路径 —— Windows 盘符（`D:\…`）与 UNC（`\\server\…`）全部被误判为相对路径：`/workspace` 永远回「无效路径」，`lark_send_local_file` 把盘符路径 join 到工作区后再以「路径不在工作区内」拒绝。
- **修复**：新增 `common/paths.ts` —— `resolveWorkspaceTarget`/`resolveInWorkspacePath` 用 `node:path` 的 `isAbsolute`（外加 win32 形状识别，跨平台兜底）与 `relative()` 做包含性检查；两处调用点已切换。

### Fix: 桥的 permissionMode 不再污染宿主全局权限默认 (GH #8)

- **根因**：启动与每次 `/permission` 都把桥的 `permissionMode` 写进宿主 `settings.permission.defaultPreset`（`@deepseek-ai/dsh-permission-presets` 将其作为**全部署**未来会话的默认），装上插件即静默把整个部署翻成 `danger-full-access`。
- **修复**（issue 内已验证的三段式）：① 删除 `syncDefaultPermission` 及其全部调用；② `dsh-adapter` 在 create/resume 后对**该会话**应用 `permissionPresets.apply(session, mode, cb → approval.setPolicy)`（新增 `permissionMode` dep）；③ 桥自身默认仍为 full access（仅辖桥会话）。`/permission` 现在只影响桥会话，回执文案注明「仅桥接会话生效」。

### Spec

- `.spec/2026-08-18-feishu-resume-streaming-gh-issues-spec.md` —— 全部变更先 spec 后 TDD（每个修复含复现测试）。

---

## 0.3.3

### Fix: GUI model switch no longer leaks into other conversations / workspaces

- **Root cause**: a model switch in the DSH Web GUI writes the GLOBAL `agentDefaultModel` service. The bridge's poll detected the change and `syncModelFollowers()` actively pushed the new default into every conversation that had never run `/model` itself, plus sent a "default model changed" notification. Result: switching the model in one chat (or one workspace) silently changed other chats and other workspaces.
- **Fix**: removed the follower push + notification. A GUI-side switch now only affects conversations created AFTER the switch; every existing conversation keeps its own model (whether set via `/model` or the default it had at first use). Feishu-side `/model` was already per-conversation and is unchanged.

### Fix: bridge fails to start — dangling `@larksuiteoapi/node-sdk` symlink

- **Root cause**: `node_modules/@larksuiteoapi/node-sdk` was a symlink pointing into a deleted sibling project, so `buildLarkClient`'s dynamic import threw "Cannot find package" and `startBridge` silently bailed (startBlocker set, no status write, no WS connection). Feishu messages were never received.
- **Fix**: replaced the dangling symlink with a real `npm install` of the SDK. Verified end-to-end with real credentials (bot info + WS long connection).

---

## 0.3.2

### Docs

- README mascot image now uses an absolute URL so it renders on npmjs.com (npm does not resolve relative image paths).

---

## 0.3.1

### Bugfix: session id collision on idle disposal (GH #5)

- **Root cause**: when `disposeIdle` removed an agent, the `generations` counter was not bumped. The next `ensureAgent()` reused the same session id, which collided with the persisted log left by the disposed agent — DSH rejected the first turn with "id collision", silently dropping the message.
- **Fix**: `dsh-adapter.ts` `disposeIdle` now synchronously removes from `tracked`, bumps `generations`, and THEN fire-and-forgets the async dispose. `conversation-manager.ts` tracks `agentId` per hook and re-attaches the fan-out listener when the agent changes.
- **Regression test**: `manager: idle sweep then message still gets reply (stale hook after disposal)`

### New: per-conversation workspace / model / mode + hung-turn recovery

- `workspace` / `model` / `mode` overrides are now scoped **per conversation key** (persisted `conversation-overrides.json`); other chats no longer follow a switch when their agent is rebuilt (idle TTL, `/new`, maxSessions pressure).
- Live model entries are per-key mutable objects for `installModelSelection`; follower chats (no `/model` override) track the bridge default — and the deployment default is polled so a GUI-side model switch is adopted and announced in Feishu.
- Watchdog: an EMPTY assistant message no longer disarms the turn watchdog (fixes the hung-chat-until-`/new` bug); text chunks and tool events refresh the deadline.
- Card action callbacks get unique pseudo message ids so a second click on the same card (model picker) is not swallowed by outbox dedupe; `chatType` resolved from the route table instead of hardcoded p2p.
- `lark_send_local_file` resolves the per-conversation workspace.

### Other

- Fixed `/lark restart` pgrep pattern to match the `dsh web` invocation.
- Updated Feishu group invite link.

---
## 0.3.0

**新增：入站请求补发（服务中断/插件更新/dsh 重启也能把没回答的消息补回来）**

- **多选意图确认卡片**：`ask_user_question` 的 `multi_select: true` 现在会渲染飞书 schema 2.0 的 `multi_select_static` 下拉多选 + 提交按钮，回调经 `uqam:<id>` op 回传选中的多个选项（此前会被单选的按钮卡片忽略多选标记）。（GH #5）

- **核心保证**：一条用户消息被 Agent **接受但处理到一半**（进程被杀 / 插件热更新 / dsh 重启）时，之前会静默丢失（dedupe 已消费、断连补偿只覆盖 WS 掉线窗口）。现在这类请求会持久化进 Inbound WAL（`<state>/inbound-wal/`），重启后自动重新触发、把回答补发给用户。
- **实现**：新增 `src/inbound/inbound-wal.ts`（崩溃安全的 JSONL 耐久日志，复用 outbox 的 `wx`+rename 落盘纪律）；message-handler 在交给 Agent 前只记录**纯文本**请求（媒体/命令不记）；turn 的可交付输出落盘（outbox 入队 / 流式卡定稿）即标完成；启动时对账，把"已接受但未交付"的请求重新投递（`handleCompensated`，跳过 dedupe）。
- **防空转**：每个请求限重放次数（默认 2 次）+ 重放时间窗（默认 30 分钟），损坏/超时的请求不会无限循环。
- **透明可见**：`/status` 与 Web 面板新增「补发」计数，显示待补发条数，补完后归零。
- **边界**：仅纯文本请求纳入补发；指令/图片/文件等不可靠重放对象不记录。幂等（dedupeKey + 已交付跳过）保证不会重复回答。

### 可靠性 / 稳定 · 5 项修复

针对「消息不丢失 + 各种中断补发 + 稳定」的安全网加固：

- **#1 修复：outbox 磁盘无限膨胀** —— `outbox.prune()` 从未被调用，`done/fatal` envelope 超保留期(默认 7 天)永不清理。现 `start()` 自调度周期清理（约 1h，可 `pruneIntervalMs` 覆盖），磁盘 segments 不再无限增长。
- **#2 修复：命令回复不再裸发** —— `bridgeHandler` 的桥命令回复（`/status /help /sessions /workspace /lark-config /mode /permission /model /new /stop …`）原直接 `sender.replyTo`（裸 await，进程死在此刻即丢），现全部改走 **durable outbox**（`command-reply`，幂等 dedupeKey），进程崩溃/重启自动补发（DSH 注册命令回复本就走 outbox，桥命令现已对齐）。
- **#3 修复：流式卡定稿失败 → 降到 outbox** —— `cardkit-stream.finalize` 原先**吞掉** final PUT 错误（卡停在"正在流式打印"，内容丢失也不报错）。现 final PUT / 无卡时 Create 失败会 **re-throw**，event-forwarder 捕获后落回 durable outbox，内容绝不丢。
- **#4 修复：/status 计数不实时** —— outbox 计数只在启动/60s 定时刷新。现 outbox 增加 `onStatsChange` 回调，随投递/失败/入队/清理实时刷新 `outboxPending/outboxFailed`，`/status` 与 Web 面板实时反映。
- **#5 修复：熔断后需手动重启才恢复** —— 熔断（quota breaker / 重连耗尽）后原需人工 `/lark restart`。现 connection-supervisor 在 **配额窗口过期后自动解除熔断、自动重连**（`tick` 检测 `resetAt`），完全自愈无需干预。


---

## 0.1.1（未发布）

对齐 pi-feishu-link 2026-08-14 实机修复轮：

- **修复：DSH Web GUI 中输入 `/lark setup` 被当普通消息交给模型**（实测根因）。ui-commands 的 `matchEnter` 只对定义了 `input` 的命令执行带参命令，否则非裸斜杠行回落到 agent。`lark` 命令现注册 `input: { hint }`；同时飞书侧 `/lark` 子命令补上分发（bridgeHandler 原缺 `lark` case）
- **修复：`/lark setup` 的 registerApp 报 `Protocol "https:" not supported. Expected "http:"`**。SDK 的 `defaultHttpInstance` 用 axios，其 1.19.x 的 `exports.default.default → index.js`（lib 源码入口）在 Node ESM 下平台解析错位，把 https 请求赶进 `http.request`。改用 fetch 实现的同协议 registerApp（device-code 流程，RFC 8628：begin → QR → poll），二维码/addons 编码与 SDK 字节兼容
- **修复：飞书发消息无响应——环境 proxy 变量导致 WS 连不上**。宿主 shell 带 `http_proxy/https_proxy` 时，SDK 共享 axios 实例按 env 走代理，axios 把 https URL 赶进 `http.request` 报协议错误，WS 端点发现与长连接全部失败。`buildLarkClient` 现对 SDK 自己的 `defaultHttpInstance` 设 `proxy:false`（保留其 response 解包拦截器；新建裸 axios 会破坏 `{code,data,msg}` 解析）。另修 status 面板 `wsReady` 从未写入状态存储的问题
- **修复：表情回执全部 400**——默认池含无效 emoji（FIRE/ROCKET/SUN/WHITE_CHECK_MARK，飞书 231001）。对齐 pi-feishu-link 的实测有效集合（大小写敏感：Fire 有效 FIRE 无效），DONE 用 `DONE` 表情；完成 DONE 表情接线（streamFor 返回真实 StreamTarget，对触发消息打 DONE，message-handler 记录 lastMessageId）
- **修复：飞书侧 DSH 注册命令（/goal 等）全部失效**——原调 `commands.run()` 方法不存在。改调 DSH 真实 API `commands.find(agent,name)` + `commands.execute(agent,line,signal)`
- **诊断包增强**：`/doctor` 从纯文本回复改为上传诊断报告文件发回飞书（对齐 pi 设计，上传失败回退文本）
- **修复：bridge agent 无任何工具**（session log 实锤 `unknown tool "bash"/"write_file"/"list_tools"/"goal_get"`）——web profile 在宿主平面禁用工具行、按会话挂载 preset；bridge 创建 agent 时未指定 preset 导致零工具。现 `meta.agentPreset: "standard"`（含 bash/fs/goal/subagent/workflow 全套）
- **修复：`lark_send_local_file` 报「无法定位当前飞书会话」**——agent.id 带每运行 nonce 后缀而 route key 不带；改用 backend.keyForSessionId 反向映射（回退剥离 nonce）
- **修复：`/workspace <path>` 切换无效**——现持久化 `workspaceRoot` 到配置并重建会话，下一条消息在新 cwd 生效（无参显示当前工作区）
- **入站多媒体（M6）**：飞书图片→下载→attachment store（ImageBlock，视觉模型）；文件→下载→有界文本提取。附件解析失败降级为纯文本，不丢消息
- **新增：模式/权限选择卡片**——飞书 `/mode` 发单选按钮卡片（标准/PTC/极简/创造，点选即切、重建会话下条生效），`/permission` 发权限卡片（只读/工作区写/Full access，点选调 DSH permission 服务切换）。默认 `agentPreset=ptc` + `permissionMode=danger-full-access`（Full access 另经 profile 用户层 sandbox-policy 持久化）；`/lark-config agentPreset=xxx` 文本通道保留
- **修复：`lark_send_local_file` 上传 400（234001）**——飞书 `im/v1/files` 的 `file_type` 只接受 `opus|mp4|pdf|doc|xls|ppt|stream`，"file" 无效。现按扩展名映射（pdf/doc/xls/ppt/mp4/opus），其余默认 `stream`（实测 `stream` 上传成功）
- **修复：bridge agent 仍只有 2 个工具（画图发文件失败）**——`meta.agentPreset` 写入 header 但工具未挂载：preset 需在 agent `setup(agentCtx)` 里显式 `agentPresets.mount(agentCtx, "standard")`（GUI 经 apiproxy 的 composeAgent 就是这样做的）。setup 现无条件执行（模型选择可选、preset 挂载必做）
- **修复：会话显示在「未分组」**——DSH 工作区记录只在 GUI 选择工作区时创建；bridge 现于 agent 创建时对会话 cwd 调 `workspaceRegistry.create()`（best-effort），/workspace 切换后同样生效
- **修复：多媒体出站（lark_send_local_file）与 /doctor 上传 400**——SDK `im.v1.file/image.create` 需要 `data:{file_type,file_name,file}` / `data:{image_type,image}`（multipart），原实现传裸 Buffer（code 9499）。同时路径检查改用 `workspaceRoot`（/workspace 切换后 agent 在工作区建的文件不再被 process.cwd() 误拒），svg 等非光栅格式自动按 file 发送
- **`/doctor` 诊断包升级为 ZIP**：解压当前会话的 DSH session log（`session.jsonl`，与 GUI Session log 导出同构）+ 脱敏 ISSUE.md + 说明打包为 zip 发回飞书；无日志或打包失败回退 .md 单文件，再回退文本
- **修复 `/help` 提示**：DSH 的 skill 是模型工具（`skill` tool）无 `/skill:name` 前缀——修正帮助卡片与 README 文案
- **修复：卡片 header 位置错误导致 `/help` 等卡片消息发送失败**——schema 2.0 的 `header` 是 body 的顶层兄弟，原实现嵌在 body 内，飞书报 ErrCode 200621；markdownCard 现把 header 放顶层
- **修复：DONE 表情只有第一条消息有**——forwarder 的 `doneIssued/hasOutput/acc` 跨 turn 残留，`turn/start` 未重置；现每轮重置，逐条消息都打 DONE（空输出仍不打）
- **修复：回复不渲染 markdown**——sendText 现自动检测 markdown 内容（标题/列表/代码块/表格/粗体）并改为 CardKit 卡片（`tag:"markdown"`）发送，纯文本仍走 text 消息（对齐 pi rich-text 模式选择）
- **修复：`/workspace ~/path` 报目录不存在**——`~` 未展开且相对路径拼到旧 cwd 前。现展开 `~`/`~/`，相对路径基于当前工作区解析
- **修复：飞书侧 `/model` 无反应**——web profile 无 dsh-command-model 插件（GUI 的 /model 是客户端命令），Tier 2 又要求会话 agent 已存在。现桥实现 `/model`（列当前+可用模型，`/model <provider>/<model>` 切换并重建会话）；Tier 2 懒创建会话 agent（首条命令消息不再跳过 DSH 命令）
- **修复：桥 agent 无 provider/model → 每轮 turn 报错、飞书无回复**（实测根因）。桥创建的 DSH agent 直接调 `ctx.agents.create({sessionId})` 未携带默认模型；真实 harness 中 `agentDefaultModel` 服务由 headless/gateway 等入口层消费，不会自动注入到裸 create。现在 adapter 像 dsh-headless 一样：读取 `agentDefaultModel.currentSelection()` → 传 `agentOptions:{provider,model}` → `setup` 里 `installModelSelection`（request-waterfall 级联）。无该服务时告警提示
- **修复：turn-supervisor watchdog 从未 arm**（`turn/start` 未映射 → `arm()` 死代码）。`SessionEventOut` 增加 `turn/start`，adapter 映射该事件，host 在 `onEvent` 里 arm
- 新增测试：adapter 默认模型注入矩阵（有/无 agentDefaultModel → create 参数）、turn/start 事件映射、assistant 文本提取、fetch registerApp 全流程（begin→QR→poll→凭据）/中止（+7 项，共 121 项）
- 卡片 schema 2.0 按钮规范：按钮平铺 `body.elements`（`width:"fill"` 防截断），回传用 `behaviors:[{type:"callback",value}]`，**移除 tag:"action" 容器**（飞书 ErrCode 200861）；卡片 action 事件接入桥命令路由（`card.action.trigger` → op 分发）
- **上传返回双形状兼容**：`uploadFile`/`uploadImage` 同时解析真实 SDK 顶层 `file_key`/`image_key` 与旧 `{data:{...}}` 包裹（`extractUploadKey`）
- `/support` → `/doctor` 改名（旧名保留兼容）；诊断/帮助文案同步
- emoji 精简为稳定集合（部分 emoji 在部分客户端字体渲染乱码）
- 开发：devDependencies 增加 `@deepseek-ai/*` 系列 + tsdown（`npm run check/build` 不再强制依赖本地 DSH checkout）
- 新增测试：卡片 schema 2.0 结构矩阵（无 action/按钮 behaviors/op 路由）、上传 key 双形状解析（+9 项，共 102 项）

## 0.1.0

首个版本。高可靠飞书/Lark 双向桥接插件：

- 持久 Outbox（JSONL + at-least-once + 幂等 + 分航道 + 失败离队不阻塞 + 崩溃恢复）
- CardKit schema 2.0 流式卡片（默认关，省流量；`/lark-config streaming.enabled=true` 热改开启）
- 每飞书会话独立 DSH agent（per-key FIFO、idle 回收、映射持久化）
- 每轮 assistant 输出逐条投递；空输出（"No response."）不发不打 DONE
- 连接自愈：probe 驱动受控重连 + QuotaGovernor 配额熔断 + 断连补偿
- 表情回执（入站随机池 + 完成 DONE，池内仅实测有效 emoji）
- 命令三级分流：桥特有（/status /doctor /sessions /workspace /stop /support /lark-config /help）→ DSH 注册命令原生调用 → 其他原样注入 agent
- 无审批默认全放开（不注册 approval 应答者；可选 denyList 纯拒绝兜底）
- 复用 DSH Web GUI（桥会话=原生 session 直接呈现；client 只加状态浮层与 setup 二维码）
- `/lark setup` 扫码一键建应用（registerApp + addons 显式订阅消息事件/群聊/表情权限）
- 一键诊断（脱敏诊断包）
- 进程内插件形态（Cordis `ctx.effect` disposer 干净卸载；多宿主 gateway 锁防护）
