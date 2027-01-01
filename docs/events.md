# 外部插件事件与接口

[返回首页](../README.md)

字段和方法随事件类型、平台权限和框架版本而异。开发前请先阅读[凭据保护要求](#安全边界)。群管理接口见[群管理与审批](groups.md)，媒体发送见[图片与文件](media.md)。

[外部插件首次应答](#外部插件首次应答) · [接收戳一戳](#接收戳一戳) · [发言统计与邀请信息](#发言统计与邀请信息) · [发言排行与消息撤回](#发言排行与消息撤回) · [this.e 事件对象字段](#thise-事件对象字段) · [安全边界](#安全边界)

## 外部插件首次应答

注册 `QQBot.beforeInteractionAck` 可在 QQ 首次应答前返回 `5` 阻止普通成员操作，或显式传递扩展码 `66`、`99`。QQ 官方文档只列出 `0` 至 `5`，扩展码的实际表现以官方回执和客户端为准。处理器限时 500 毫秒。详见[回调示例及约定](interaction-ack.md)。

## 接收戳一戳

适配器按 QQ 官方消息顶层的 `message_type=104` 和 `nudge` 识别戳一戳。用户手打的“戳了戳你”仍是普通消息。适配器默认不自动回复，外部插件可以通过 `e.reply()` 发送常规消息。当前不支持主动戳人或原生回戳。

| 官方来源 | TRSS 主事件 | 接收条件 |
|---|---|---|
| `GROUP_MESSAGE_CREATE` | `notice.group.poke` | 群全量，戳向当前机器人，即使没有 `mentions` 也可在仅回复 @ 模式接收 |
| `GROUP_AT_MESSAGE_CREATE` | `notice.group.poke` | 群非全量，戳向当前机器人 |
| `C2C_MESSAGE_CREATE` | `notice.friend.poke` | 好友私聊，允许目标缺少 `bot` 和 `is_you` |

群聊优先使用 `nudge.to.is_you`，缺失时仅用当前机器人、AppID、正式或沙箱环境及该群已确认的机器人 `member_openid` 核对。仅有 `bot=true` 无法确定是哪台机器人。明确戳向其他人、身份冲突或缺少可用消息 ID 时，保留可识别会话的历史，不触发通知。消息防护、只读、使用范围、黑名单和注销限制继续生效。

新旧 TRSS 插件可声明 `event: 'notice.*.poke'` 同时处理群聊和好友，也可只订阅上表中的事件。插件和规则精确声明 `notice.notify.poke` 时，在同一次插件匹配中兼容，`e.notice_type` 仍为 `group` 或 `friend`，遵循原有优先级和禁用规则。`Bot.on('notice.notify.poke', fn)` 直接监听会收到 `notice_type='notify'` 的兼容通知，仅触发这个事件名，不再次触发 `notice`。直接监听独立于插件加载器，建议同一个处理函数只选一种订阅方式。

```js
export class PokeReply extends plugin {
  constructor () {
    super({ name: '戳一戳回复示例', event: 'notice.*.poke', priority: 100 })
  }

  async accept (e) {
    if (e.target_id !== e.self_id) return false
    await e.reply(`${e.sender.card || e.sender.nickname}，收到啦！`)
    return 'return'
  }
}
```

- `e.user_id` 和 `e.operator_id` 是适配后的发起者身份，`e.target_id === e.self_id`。原始身份和动作见 `e.nudge.from`、`e.nudge.to`、`e.nudge.action`，展示动作见 `e.action`。群名片优先展示，缺少可用昵称和名片时显示“空昵称用户”，这个占位名不会写入用户资料。
- `e.raw_message` 保留原文，`e.raw._qqbotOriginalEvent` 保留官方帧。`e.reply()` 使用内层 `d.id` 作为 `msg_id`，外层 `e.event_id` 仅标识事件。戳一戳不进入普通消息命令处理，不生成虚拟 @。
- 群全量与非全量的同一次戳一戳按共享消息标识合并派发，原始消息按来源保留历史和本地序号。新记录可搜索原文、“戳一戳”或动作名，导出保留原件。旧记录可按原文搜索，查看近期发言时对“戳了戳你”结尾的旧记录按原件核对类型。升级不重建历史索引，不重算旧统计。
- 有效戳一戳计入上行和互动。群双推在断线重放时沿用首次统计的来源和日期。发言榜、入群后发言次数、真实 @ 和非 @ 发言次数、严格应答率均不计入。普通应答结果和首轮互动沿用现有统计规则。
- 群聊和好友通知均可用 `e.recallMsg(消息ID)` 撤回机器人自己的回复，撤回结果以官方回执为准。

## 发言统计与邀请信息

### `this.e.raw.chat`

`this.e.raw.chat` 来自发言统计，常见结构如下：

```js
{
  user_openid: '...',
  scope: 'group' | 'private' | '',
  target_openid: '...',
  today: 0,
  yesterday: 0,
  week: 0,
  month: 0,
  total: {
    today: 0,
    yesterday: 0,
    week: 0,
    month: 0
  },
  breakdown: {
    today: { group: 0, private: 0 },
    yesterday: { group: 0, private: 0 },
    week: { group: 0, private: 0 },
    month: { group: 0, private: 0 }
  }
}
```

说明：

- `Breakdown` 表示按会话类型拆分后的明细统计。
- `group` 是群聊发言数，`private` 是私聊发言数。
- 顶层的 `today / yesterday / week / month` 是当前 `scope` 对应会话的统计值。
- `total` 是不区分会话类型的合计值。
- `scope` 为空时，通常表示只拿到了汇总统计，没有指定当前会话。

外部插件可通过 `await this.e.otherchat(userOpenid, groupOpenid)` 查询指定用户发言统计：

- `userOpenid` 必填，传用户 openid。
- `groupOpenid` 可选，传群 openid 时返回该用户在指定群的统计。
- 返回结构与 `this.e.raw.chat` 一致，包含 `today / yesterday / week / month`。

### `this.e.raw.active`

群消息和群按钮回调会注入当前群的累计活跃用户统计：

```js
{
  user: 123,
  activeat: 80,
  activenoat: 70
}
```

- `activeat` 是累计至少一次 @ 机器人或点击群按钮的去重用户数。
- `activenoat` 是累计至少一次未 @ 机器人的全量群消息去重用户数。
- `user` 是两个用户集合的并集去重数，不能将前两项直接相加。
- 同一用户可因不同消息同时属于 `activeat` 和 `activenoat`；同一消息的全量与 @ 双事件会按消息别名合并，不会误计入两类。
- 机器人自身消息只读取统计，不计入活跃用户。关闭全量消息后保留已累计的 `activenoat`，只停止新增。

### `this.e.raw.invite.otherkick`

- `otherkick` 表示由当前用户邀请机器人进入、后来由其他用户移除机器人的累计去重群数。
- `otherkicktime` 是最近一次对应移除时间；原邀请者自己移除机器人时不增加 `otherkick`。
- 同群再次邀请后又被他人移除，更新最近移除时间，群数仍按群去重。重新入群时缺少邀请人也会开启新一轮记录，无效操作人不进入排行。群成员状态分别核对网关进退群序号和发言时间，迟到的较早退群事件不会覆盖更新的发言证据。
- 统计按群邀请生命周期关联，重复退出和乱序旧事件不会重复或错误归属；旧数据无法确认邀请者时不会补造统计。

### 群活跃兼容

```js
this.e.raw.active
this.e.group.active
Bot[xxx].pickGroup(group_openid).active
Bot[xxx].pickgroup(group_openid).active
```

统计结构为：

```js
{
  user: 123,
  activeat: 80,
  activenoat: 70
}
```

- `user` 是 @ 和非 @ 用户集合的并集去重数。
- `activeat` 和 `activenoat` 都是累计去重用户数，不是消息数。
- 同一消息的全量事件和 @ 事件会按消息别名去重，不会因为事件重复把同一用户错误归类。
- 同一用户因不同消息同时出现在两个集合中是合法情况。
- 关闭全量消息后保留已有 `activenoat` 累计值，只停止新增。

### 邀请移除统计

```js
this.e.raw.invite.otherkick
this.e.raw.invite.otherkicktime
```

- `otherkick` 表示由该用户邀请机器人入群、后来被其他成员移除的累计去重群数。
- 原邀请者自己移除机器人时不增加 `otherkick`。
- 群邀请生命周期、重复退群事件和乱序事件会进行去重及时间校验。
- 入群状态保存或成员缓存清理失败后立即被移出时，移出记录会携带本次入群的邀请信息，按顺序补记邀请和移出。已离群时不补发破冰消息。

## 发言排行与消息撤回

### this.e.chatrank()

调用 `await this.e.chatrank(groupOpenid)`，返回当前群今日/昨日发言排行：

```js
{
  today: [],
  yesterday: [],
  todayWithBot: [],
  yesterdayWithBot: []
}
```

说明：

- 只对群聊有效。
- 默认排行排除机器人。
- `todayWithBot`、`yesterdayWithBot` 包含机器人。
- 已退群成员不再计入排行。

### this.e.recallMsg()

新增 `this.e.recallMsg(messageId, targetId, targetType)`，并兼容旧插件的 `e.group.recallMsg()` / `e.friend.recallMsg()`。

当前私聊可直接用 `await e.friend.recallMsg(messageId)` 撤回机器人发出的消息。显式指定私聊目标时，支持原始 OpenID 和带当前机器人前缀的 `e.user_id`，例如 `await e.recallMsg(messageId, e.user_id, 'user')`。不能撤回对方发来的私聊消息。

TRSS 群聊和私聊可用 `await e.reply('临时提示', false, { recallMsg: 30 })` 设置定时撤回。直接送达的分包沿用框架的撤回逻辑，待审分包在审核通过并取得正式消息 ID 后分别计时。审核拒绝不会触发撤回，全部待审时也不会提前撤回用户原消息。

支持能力：

- 使用真实 `ROBOT1.0_...` 消息 ID 撤回。
- 自动处理外层事件 ID 与真实消息 ID 的映射。
- 支持 `REFIDX_...` 回复索引撤回。
- 当官方只给引用内容时，使用内容指纹回退匹配近期真实消息 ID。
- URL 编码消息 ID，避免 `/` 等字符破坏接口路径。
- 保护群主/管理员消息，不盲撤。
- 使用真实消息 ID 或精确匹配的引用时，由 QQ 官方接口判定撤回权限。通过本地历史查找引用时，先筛选当前 Bot、AppID 和环境，再取该对话最近 500 条记录。群引用无法精确定位时，插件仅使用该引用在同群的正文，并要求候选唯一。正文达到指纹截断长度时跳过内容匹配。多包回复按各自的正式消息 ID 撤回。
- 正文匹配把换行和制表符视为空格。撤回时一并核对等待写入、正在写入和已保存的索引，排除当前消息及共享别名的全量和 @ 副本。引用原文在整理空白前已达 500 字符、引用索引不一致、消息分隔标记有歧义或 SDK 与官方原件正文冲突时，停用正文匹配和旧缓存回退。
- 引用作者明确为机器人时，正文匹配只考虑本机器人发送的消息。明确为普通用户时，只考虑普通成员消息。作者类型互相矛盾或多个 `ref_msg_idx` 不一致时，不能凭正文或缓存撤回。
- 引用识别支持官方 `message_reference.message_id`、SDK `source` 和 reply 消息段。正文回退会排除当前消息、同一消息的副本以及后续消息。无法唯一定位或正文达到 500 字符时不靠正文推断序号。欢迎、破冰和主动 Markdown 消息使用同一正文指纹规则。
- 群聊和私聊明确引用正式消息 ID 时，找不到对应历史会保留 `source.seq = 0`。只有缺少正式 ID 时才尝试按临时索引或正文唯一匹配。达到 500 字符的指纹不参与正文匹配，即使末尾恰好是空格。
- SDK 将 `ref_msg_idx` 或 `msg_elements.msg_idx` 回填到 `reply_id` 后，仍按引用索引查找历史别名。索引即使形如 `ROBOT1.0_...`，也可通过引用定位到对应的正式消息 ID。原事件明确提供的正式 ID 仍按原值精确查找。
- 普通引用索引同时命中一条消息的正式 ID 和另一条消息的别名时，`getReply()` 返回 `null`。私聊 `TMP_`、`REFIDX_` 的发送索引已过期时，可用本次引用唯一匹配的本机历史消息撤回，不能撤回对方发来的消息。
- 同一引用里出现多个不同的正式消息 ID 时，`getReply()` 返回 `null`，群聊、私聊、频道和频道私信均不能使用临时引用索引撤回。仍可明确指定正式消息 ID 撤回。私聊引用索引和被动回复额度均按同一用户 OpenID 合并大小写，群 ID 保留原写法。
- `e.group.recallMsg()` 和 `e.friend.recallMsg()` 同样核对原事件的引用证据。明确指定正式 ID 时只撤回对应消息，即使另一条回包的引用别名与它相同。共享引用仍可关联正常多包回复。频道和频道私信支持嵌套在 `data`、`result` 中的引用索引。
- 频道或频道私信审核通过后，合并发送回执和审核事件里的引用索引。独立消息共用同一索引时，请使用正式消息 ID 撤回。批量撤回时每个正式 ID 只请求一次，返回的布尔数组按原输入顺序保留每一项。可读取 `results`、`attempted`、`success_count`、`failed_count` 和 `unconfirmed_count` 查看实际请求的结果。无法解析的引用按输入值去重，与连接失效后未执行的目标一起计入 `skipped_count`。序列化数组时仍只有布尔值。
- 频道私信审核首次唯一绑定会话后，后续仅携带相同 `channel_id` 的审核通知也沿用首次决定。批量撤回即使全部失败或结果未确认，失败摘要仍列出未执行目标数。
- 频道私信中的召回任务结果进入审核后，仅带频道号的通过通知也能结算对应投递、补记下行 DAU 和引用索引。同一审核先带会话号、后补频道号时，只发一次审核通知。
- 频道私信审核先于发送回执到达或两者并发处理时，回执确认会话号和频道号对应关系后，两个字段共用首次审核决定和通知。重启后仍保留首次审核事件原文。
- 另一私信会话已有相同审核 ID 的待审投递时，仍按各自的会话号和频道号核对早到的审核。另一会话的待审记录不会使当前会话重复通知或改用第二次决定。
- 两种定位字段的审核都早于回执时，分别保存原始帧，暂缓可能重复的通知。即使多个私信会话的审核交错到达，也要等回执唯一确认同一投递后，才沿用该会话首次收到的决定；不同会话分别结算。关联未确认满 60 秒后，恢复任务允许独立派发待处理通知，避免无回执时永久漏报。仅凭相同审核 ID 不合并会话。
- 频道和频道私信批量撤回的 `attempted` 只统计实际发出的请求。传输前准备失败计入 `skipped_count` 和 `failed_count`，错误保留在 `results`，不计入未确认，也不影响后续目标。

**未撤回回复**：在 `#QQBot高级设置` 中切换，或使用命令：

```text
#QQBot高级设置 未撤回 开启
#QQBot高级设置 未撤回 关闭
```

按机器人账号独立保存，升级后默认关闭，需手动开启。关闭只停止群聊和私聊自动回复「撤回失败/未撤回」或「撤回部分成功」，不影响撤回请求、调用方收到的结果和本地日志。开启后，失败回复包含错误码和脱敏的事件元数据，不发送原始事件正文、鉴权 token 或签名扩展。

一次批量撤回中，引用索引展开后按最终消息 ID 去重，分别统计成功、失败和未确认的结果。单条引用查询失败时继续处理其他目标。账号或 Session 失效时停止后续请求并报告未执行数量，此时尚未展开的引用按一个输入计算。

群聊和私聊的 `attempted` 只统计实际发出的请求。引用解析或请求准备失败时，该目标计入 `skipped_count`，同时保留在 `results` 和 `failed_count` 中。两项计数可能重叠。

- 群临时引用无法精确匹配时，正文回退要求撤回索引只有一个有效目标，再核对同账号环境、同群、引用前十分钟的历史。发现不同 ID 的同文消息、历史核对异常或窗口过大无法查清时，不发起正文撤回。历史没有对应记录时仍允许索引唯一匹配。精确引用、明确消息 ID 及本地多包映射继续按各自规则处理。

## 消息段与虚拟身份

- `this.e.raw.v_id`：群聊/私聊事件取触发用户 openid 计算虚拟 ID（复用缓存），频道事件不写；无 @ 时不改变 `this.e.at` / `this.e.raw.at_id`。
- `this.e.raw.is_has_new_join_request`：收到新加群申请且未查看时为 `true`；调用 `getjoinMsg` / `getSystemMsg` 后清除。
- 群聊和私聊按附件类型生成消息段。`this.e.img` 提供图片 URL 数组，`this.e.file` 提供普通文件段。可用 `await this.e.reply(this.e.file)` 转发文件。文件和 Markdown 图片优先使用 `file`，缺少该字段时使用 `url`。

## this.e 事件对象字段

> 事件对象由插件构造后交给 Yunzai loader 统一补字段。下面按“插件注入 → loader 补全 → 按事件类型存在”三部分列全。标了“条件”的字段只在对应事件/配置下存在。

### 1. 插件在 makeMessage 中注入的字段（所有消息事件）

| 字段 | 说明 |
| --- | --- |
| `this.e.raw` | 官方 SDK 原始事件对象，插件会追加缓存/兼容字段（见下方 raw 字段说明） |
| `this.e.bot` | 当前机器人对象 |
| `this.e.client` | bot 的兼容客户端对象，额外提供 `getSystemMsg()` |
| `this.e.self_id` | 当前机器人 QQ |
| `this.e.post_type` | 事件类型，消息为 `message` |
| `this.e.message_type` | `private` / `group` / `guild` / `direct` |
| `this.e.sub_type` | 如 `friend`、`callback` 等 |
| `this.e.message_id` | 当前消息 ID |
| `this.e.user_id` | getter，返回 `this.e.sender.user_id` |
| `this.e.message` | 标准 segment 消息数组 |
| `this.e.raw_message` | 规范化纯文本消息 |
| `this.e.reply` | 回复当前会话：`this.e.reply(msg, quote?, data?)` |
| `this.e.recallMsg` | 撤回：`this.e.recallMsg(messageId, targetId?, targetType?)` |
| `this.e.chatrank` | 函数：`this.e.chatrank(groupOpenid?)`，返回 `{ today, yesterday, week, month, todayWithBot, yesterdayWithBot, weekWithBot, monthWithBot }`，均为数组 |
| `this.e.otherchat` | 函数：`this.e.otherchat(userOpenid, groupOpenid?)`，返回该用户在私聊/群聊的发言统计 |
| `this.e.reply_id` | 被引用消息 ID（无引用为空） |
| `this.e.getReply` | 异步函数：`await this.e.getReply()` 返回 `{ message_id }` 或 `null` |
| `this.e.source` | 存在引用时为 `{ seq }`；`seq` 为本地最近发言序号，匹配后更新 |
| `this.e.at` | 条件：全量群消息或好友私聊且被 @ 时存在，为虚拟 @ 用户 ID |
| `this.e.seq` | 条件：消息被本地记录后存在，为发言记录序号 |
| `this.e.full_message` | 条件：GROUP_MESSAGE_CREATE 全量群消息存在，为过滤/判定结果对象 |
| `this.e.atBot` | 条件：全量群消息判定应分发时为 `true` |
| `this.e.recall` | loader 绑定：`this.e.recall()` 撤回当前消息（群聊/私聊，有 `message_id` 且有 `friend/group.recallMsg` 时） |

### 2. loader 统一补全的字段（dealEvent / prepareEvent）

| 字段 | 说明 |
| --- | --- |
| `this.e.msg` | 拼接后的文本消息（多行合并），`xml`/`json` 段也会拼入 |
| `this.e.img` | 图片 URL 数组（`image` 段） |
| `this.e.file` | 文件段对象（`file` 段） |
| `this.e.atBot` | 是否 @ 了机器人（`at` 段且 `qq === self_id`） |
| `this.e.at` | 最后被 @ 的用户（loader 从 `at` 段补充） |
| `this.e.reply_id` | loader 从 `reply` 段补充 |
| `this.e.getReply` | loader 补充：`this.e.group.getMsg?.(id)` 或 `friend.getMsg?.(id)`，若存在 |
| `this.e.isPrivate` | 私聊或好友通知时为 `true` |
| `this.e.isGroup` | 群聊或群通知时为 `true` |
| `this.e.isMaster` | 用户是否为该机器人的主人（来自 `config.other.master`） |
| `this.e.hasAlias` | 群聊中以机器人别名开头时，别名被移除且为 `true` |
| `this.e.only_reply_at` | 是否仅回复 @ 消息 |
| `this.e.logText` | 日志用户串 |
| `this.e.logFnc` | 日志方法串（发送统计使用） |
| `this.e.sender` | 发送人对象 |
| `this.e.group_name` | 群名（无则 fallback） |
| `this.e.adapter_id` | 适配器 ID |
| `this.e.adapter_name` | 适配器名称，QQBot 为 `QQBot` |
| `this.e.friend` | 好友对象 |
| `this.e.group` | 群对象 |
| `this.e.member` | 群成员对象 |

### 3. 群聊消息追加

| 字段 | 说明 |
| --- | --- |
| `this.e.group_id` | 群标识，官方群格式为 `机器人QQ:群openid`，频道为 `qg_频道ID-子频道ID` |
| `this.e.group_openid` | 官方群 openid（32 位十六进制），频道无 |
| `this.e.group` | `this.e.bot.pickGroup(this.e.group_id)` 结果 |
| `this.e.member` | 群成员对象（含官方作者信息） |
| `this.e.sender.role` | 成员角色（`owner` / `admin` / `member`） |
| `this.e.sender.permission` | 同 role |

### 4. 私聊消息追加

| 字段 | 说明 |
| --- | --- |
| `this.e.friend` | `this.e.bot.pickFriend(this.e.user_id)` 结果 |
| `this.e.friend.getChatHistory(seq?, count?)` | 读取该好友的本地发言记录 |
| `this.e.friendgetChatHistory(seq?, count?)` | 同上的兼容别名（仅好友私聊） |

### 5. 群对象追加（makeMessage 后）

| 字段 | 说明 |
| --- | --- |
| `this.e.group.getChatHistory(seq?, count?)` | 读取该群的本地发言记录 |
| `this.e.group.active` | 当前群累计去重活跃统计 `{ user, activeat, activenoat }`；`Bot[xxx].pickGroup(groupId).active` 同样可用，并兼容小写 `pickgroup` |

### 6. this.e.raw 的插件追加字段

| 字段 | 说明 |
| --- | --- |
| `this.e.raw.self_openid` | 机器人自身 self openid（getter，来自配置缓存） |
| `this.e.raw._qqbotFullMessageCreate` | 是否 GROUP_MESSAGE_CREATE 全量消息 |
| `this.e.raw._qqbotFullMessageRecorded` | 是否已记录为全量群 |
| `this.e.raw.seq` | 本地发言序号 |
| `this.e.raw.reply_id` | 被引用消息 ID |
| `this.e.raw.at_id` | 虚拟 @ 用户 ID |
| `this.e.raw.v_id` | 用户虚拟 @ ID |
| `this.e.raw.is_has_new_join_request` | 该机器人是否有未读加群申请 |
| `this.e.raw.iscancelled` | 用户是否处于注销/封禁 |
| `this.e.raw.invite` | 邀请/好友/召回本地状态（群聊、私聊、通知事件） |
| `this.e.raw.active` | 当前群累计去重活跃用户 `{ user, activeat, activenoat }`（群消息、群按钮回调） |
| `this.e.raw.chat` | 用户/群发言统计（全量群消息、好友私聊） |
| `this.e.raw.qqbot_group_info` | 群 info 官方缓存 |
| `this.e.raw.qqbot_bot_state` | bot_state 官方缓存 |
| `this.e.raw.group_name` | 缓存群名 |
| `this.e.raw.group_member_num` | 缓存群人数 |
| `this.e.raw.member_openid` | 机器人群内 openid |
| `this.e.raw.member_role` | 机器人群角色 |
| `this.e.raw.allow_proactive_msg` | 是否允许主动消息 |
| `this.e.raw.qqbot_group_cache_status` | `{ info: 'ok'\|'missing'\|'error', bot_state: 'ok'\|'missing'\|'error'\|'不是管理员' }` |

群 `bot_state.allow_proactive_msg_known` 为 `true` 时，表示 QQ 明确返回了布尔型主动发言权限。`QQbot-manage` 的 `#群管状态` 可用它区分「不允许」和「未核实」：缓存中的 `allow_proactive_msg` 为 `false` 但标记缺失或为 `false` 时，显示「未核实」，不视为已确认关闭。旧缓存无需迁移，原字段和发送判断不变。

### 7. 按钮回调事件（sub_type = 'callback'）

| 字段 | 说明 |
| --- | --- |
| `this.e.raw` / `this.e.bot` / `this.e.self_id` | 同消息事件 |
| `this.e.post_type` | `message` |
| `this.e.message_id` | 按钮绑定的消息 ID |
| `this.e.message_type` | `private` / `group` 等 |
| `this.e.sub_type` | `callback` |
| `this.e.sender` / `this.e.user_id` | 点击者 |
| `this.e.message` | `[reply段, text段]`，text 为按钮命令 |
| `this.e.raw_message` | 按钮命令文本 |
| `this.e.reply` | 回复回调（带 event_id 引用） |
| `this.e.friend` / `this.e.group` | 按事件类型存在 |
| `this.e.group_id` / `this.e.group_openid` | 群按钮回调存在 |

### 8. 通知事件对象（经 Bot.em 发射，字段按类型存在）

| 字段 | 说明 |
| --- | --- |
| `this.e.raw` / `this.e.bot` / `this.e.self_id` | 同消息事件 |
| `this.e.post_type` | `notice` |
| `this.e.notice_type` | `group` / `friend` / `guild` / `channel` / `forum` 等 |
| `this.e.sub_type` | `increase` / `decrease` / `member.increase` / `member.decrease` / `receive_open` / `receive_close` 等 |
| `this.e.notice_id` | 通知 ID |
| `this.e.group_id` / `this.e.group_openid` | 群通知存在 |
| `this.e.user_id` / `this.e.member_openid` | 相关用户 |
| `this.e.sender` / `this.e.member` | 部分通知存在 |
| `this.e.reply` | 部分群通知注入（可回复原会话） |
| `this.e.raw.invite` | 群成员进出、好友增删时存在 |
| `this.e.raw._qqbotFullMessageRecorded` | 机器人进群通知时存在 |

### 9. 消息审核通知（主动消息审核）

| 字段 | 说明 |
| --- | --- |
| `this.e.post_type` | `notice` |
| `this.e.notice_type` | `message_audit` |
| `this.e.sub_type` | `pass` / `reject` |
| `this.e.notice_id` / `this.e.audit_id` | 审核 ID |
| `this.e.message_id` | 被审核消息 ID |
| `this.e.audit_time` / `this.e.create_time` | 时间 |
| `this.e.is_passed` | 是否通过 |
| `this.e.group_id` / `this.e.user_id` | 相关群/用户 |

群聊和私聊直接返回真实消息 `id` 时，插件立即确认送达并使用 `ext_info.ref_idx` 建立引用映射。旧回包同时携带 `id` 和 `audit_id` 时，只要它们指向同一审核单，就先记为待审核。只收到 `ref_idx` 时，发送结果显示为「发送结果未确认」。

插件按原 Bot、AppID、环境、会话目标和审核 ID 结算已登记的发送。审核帧缺少目标时会保留原件，已有登记能确定唯一会话才结算，归属不明的投递继续待审。高级欢迎先预留发送额度，通过后计入已送达，拒绝后释放预留。重复审核事件只结算一次。

消息发送仅在 HTTP 200 或 201 且回包包含有效消息 ID 时确认送达。HTTP 202 携带的 ID、与多层回包中失败或待处理状态冲突的 ID 均不能单独证明送达；待审核回执继续按审核 ID 结算。审核通知的 `audit_time`、`create_time` 统一以秒表示，无效时间显示为 `0`。审核时间无效时按本地处理时间结算，保留官方原始事件。

单条回执的 `data` 和 `result` 可同时提供相同的审核 ID，审核通过时保留两处分支的索引别名。独立分包或相互冲突的审核 ID 不合并。存在官方审核事件时，通知与结算均以官方原始事件中的审核 ID、消息 ID 和目标身份为准。

同一回包同时给出审核 ID 和明确失败证据时，保留未确认保护，不登记待审核任务。遇到 `queued`、`accepted`、`in_progress` 等状态时按尚未确认处理，即使带有业务错误码也不自动重发。

HTTP 202 即使附有业务错误码也不自动重发消息、不释放被动回复额度、不降级上传。高级欢迎回包同时含有禁言或离群错误码和待处理状态时，按结果未知处理，不累计明确失败次数。

HTTP 202、503 等未确认响应即使带有 `40034128` 也只占用本次回复额度。明确拒绝且确认过期时才关闭整个回复窗口。未注明目标的审核结果一旦唯一关联到某次投递，同一目标随后补发的结果沿用首次结算和通知记录。

同一分包任一层的 `id`、`message_id` 或 `msg_id` 出现 `msg_auditid_` 占位消息 ID 时，外层回显的 ID 也不能确认送达。混合批次的汇总 ID 数组含占位符时，仍单独判断其他分包的有效回执。存在待处理或审核占位分包时，其他分包的明确失败不会触发整批重发或加群通知转发主人。

同时检查回包中的 `data` 和 `result`。同一回包中同时出现业务错误和审核占位符、嵌套待审核状态等矛盾信息时，按结果未确认处理，保留被动回复额度占用，不自动降级重发。

同一分包内出现不同的正式消息 ID 时，按发送结果未确认处理，即使带有业务错误码也不自动重发或降级重发；独立分包仍分别判断。WS 主人通知的数字 ID 和等值字符串按同一 ID 判断。审核通过事件的 `message_id` 和 `msg_id` 若给出不同的正式消息 ID，等待后续明确回执再结算。

聊天记录 TXT 会保存续传进度，重启后原编号在剩余有效期内仍可使用。旧版本生成且无法确认来源环境的未发分卷需要重新导出。新建导出会记录每卷的字节数和 SHA-256，上传前发现内容变化会报告卷号并保留进度。续传按生成时的卷名核对审核结果，单独列出已被拒绝的卷。末卷待审或送达未确认时，即使未取得审核 ID，操作者也可在 10 分钟内从原对话发送 `#QQBot导出发言 续传 <编号>` 查询回执，不会重复上传或延长查询期限。

任一分卷发出后保存进度失败时，回复会列出已发送卷数和原任务编号。请使用 `#QQBot导出发言 续传 <编号>` 核实进度并发送剩余分卷。已送达或送达未确认的卷不会自动重发。官方附件数组为空或缺少名称时，TXT 使用已保存的文件名补全，保留官方原件。

旧任务同时存在待核实回执和未发分卷时，原操作者仍可在原对话用续传命令查询已提交分卷的回执。无法确认来源环境的剩余分卷不会发送，也不会阻止新建聊天记录或错误日志导出。

---

## this.e.sender

| 字段 | 说明 |
| --- | --- |
| `this.e.sender.user_id` | 发送者用户 ID |
| `this.e.sender.nickname` | 昵称 |
| `this.e.sender.card` | 群名片（群聊） |
| `this.e.sender.avatar` | 头像（部分事件） |
| `this.e.sender.role` / `this.e.sender.permission` | 群聊时为成员角色 |
| `this.e.sender.guild_id` / `this.e.sender.channel_id` | 频道事件 |
| `this.e.sender.src_guild_id` / `this.e.sender.src_channel_id` | 频道私聊来源 |

---

## this.e.group（pickGroup 返回，含全部方法）

字段：

```js
this.e.group.self_id
this.e.group.bot
this.e.group.group_id
this.e.group.group_openid
this.e.group.group_name
this.e.group.group_finger_memo
this.e.group.group_class_text
this.e.group.group_tags
this.e.group.group_member_num
this.e.group.owner_openid     // 当前缓存的群主 OpenID
this.e.group.recv_msg_setting // all、only_mention 或 mention_and_context
this.e.group.admin_permissions // 官方配置项数组，未取得时可能为空或缺失
this.e.group.bot_state        // { member_openid, joined_at, allow_proactive_msg, allow_proactive_msg_known, recv_msg_setting, member_role, admin_permissions, fetched_at, error }
this.e.group.is_admin         // 当前机器人在本群是否为管理员/群主；未知为 false，动态读取 bot_state 缓存
this.e.group.info             // 当前群缓存，群基本资料见 .info.info，机器人状态见 .info.bot_state
```

方法：

```js
this.e.group.sendMsg(message)                 // 发消息
this.e.group.sendFile(file, name?)            // 发文件（loader 补全）
this.e.group.makeForwardMsg(message)          // 构造转发（loader 补全）
this.e.group.sendForwardMsg(message)          // 发送转发（loader 补全）
this.e.group.getInfo()                        // 返回缓存对象（loader 补全）
this.e.group.pickMember(userOpenid)
this.e.group.recallMsg(messageId, targetId?, targetType?)
this.e.group.getMemberMap()                   // 群成员 Map
this.e.group.getChatHistory(seq?, count?)     // 本地发言记录（官方群消息后存在）

this.e.group.getjoinMsg(force?)               // 加群申请：false/0 读缓存，true/1 刷新官方接口
this.e.group.getannounce({ cursor: '', limit: 10 }) // 单页群公告和入群须知，两个参数均可省略
this.e.group.setGroupAddRequest(flagOrSequence, approve, reason?, block?)  // 审批加群
this.e.group.getMuteMemberList()              // 禁言列表
this.e.group.muteMember(userOpenid, duration?)// 禁言/解禁（duration 秒，0 解禁）
this.e.group.setMemberMuteState(userOpenid, op, until?) // 单次新增、修改或解除禁言，不自动重试
this.e.group.kickMember(userIdOrArray, reason?, black?) // 踢人；reason 仅占位，black 仅 true/1 请求同时拉黑
this.e.group.refreshMemberRole(userOpenid)     // 显式核实成员角色与机器人标记（需官方接口权限）
this.e.group.moderation                       // 外部群管插件接口，version 为 1

this.e.group.getGroupInfo()                   // 刷新群 info 接口并返回缓存
this.e.group.getBotState()                    // 刷新 bot_state 接口并返回缓存
this.e.group.refreshInfo()                    // 刷新 info + bot_state 并返回缓存
this.e.group.getinfo()                        // 读取当前缓存，不改动
this.e.group.refreshinfo()                    // 强制刷新 info + bot_state；同类请求在途时复用，不重复请求
```

### getinfo() 返回结构

```js
{
  self_id,
  group_openid,
  created_at,
  last_seen_at,
  pending_refresh: { reason, options, created_at } | null,
  info: { group_openid, group_name, group_finger_memo, group_class_text, group_tags, group_member_num, owner_openid, owner_union_openid, union_group_openid, fetched_at, error },
  bot_state: { member_openid, joined_at, allow_proactive_msg, allow_proactive_msg_known, recv_msg_setting, member_role, admin_permissions, fetched_at, error }
}
```

`error` 结构：`{ status?, code?, err_code?, message, trace_id?, at }`；`bot_state.error.message` 为 `不是管理员` 表示机器人在该群不是管理员（不是致命错误）。

---

## this.e.member（pickMember 返回）

字段：

```js
this.e.member.self_id
this.e.member.bot
this.e.member.group_id
this.e.member.group_openid
this.e.member.user_id
this.e.member.user_openid
this.e.member.member_openid
this.e.member.nickname
this.e.member.card
this.e.member.avatar
this.e.member.bot            // 是否机器人
this.e.member.role           // owner / admin / member
this.e.member.permission     // 同 role
this.e.member.is_owner       // role === 'owner'
this.e.member.is_admin       // role === 'admin' || role === 'owner'
```

`pickMember(user_id)` 的角色属性动态读取当前 Bot、当前群的已有成员缓存；未知角色返回 `member`，`is_admin` / `is_owner` 返回 `false`，不使用好友或其他群的身份。选择机器人自身时优先使用该群 `bot_state`。读取这些属性不会发起成员详情请求；需要刷新机器人自身身份时可显式调用 `await e.group.getBotState()`。

成员对象在首次成功解析后固定绑定完整 OpenID；虚拟 ID 的后续迁移、重分配或冲突不会使已有对象改指其他成员。`member.getInfo()` / `member.info` 返回当前群成员缓存视图，包含 `group_id`、`group_openid`、`user_id`、`member_openid`、角色、名片及管理标志，不再返回只有好友资料的结构。

方法：

```js
this.e.member.sendMsg(message)
this.e.member.sendFile(file, name?)
this.e.member.makeForwardMsg(message)
this.e.member.sendForwardMsg(message)
this.e.member.getInfo()
this.e.member.recallMsg(messageId, targetId?, targetType?)
this.e.member.getAvatarUrl()
this.e.member.muteMember(duration?)       // 禁言/解禁
this.e.member.getMuteMemberList()
this.e.member.kickMember(reason?, black?) // 踢出选中成员；不传参数只踢出、不拉黑
```

---

## this.e.friend（pickFriend 返回）

字段：

```js
this.e.friend.self_id
this.e.friend.bot
this.e.friend.user_id
this.e.friend.nickname
this.e.friend.avatar
```

方法：

```js
this.e.friend.sendMsg(message)
this.e.friend.sendFile(file, name?)
this.e.friend.makeForwardMsg(message)
this.e.friend.sendForwardMsg(message)
this.e.friend.getInfo()
this.e.friend.refreshInfo()  // 显式刷新，仍遵守冷却及限速
this.e.friend.info           // 缓存资料；username/avatar/friend/allow_proactive_msg及时间、有效期、错误摘要
this.e.friend.recallMsg(messageId, targetId?, targetType?)
this.e.friend.getAvatarUrl()
this.e.friend.getChatHistory(seq?, count?)   // 好友私聊消息后存在
```

---

## this.e.bot（机器人对象，插件构造）

稳定字段：

```js
this.e.bot.adapter          // QQBotAdapter 实例
this.e.bot.sdk              // qq-official-bot 实例
this.e.bot.uin              // 机器人 QQ
this.e.bot.info             // { id, ...连接配置 }
this.e.bot.nickname         // SDK nickname getter
this.e.bot.avatar           // QQ 头像 URL getter
this.e.bot.version          // { id, name, version }
this.e.bot.stat             // { start_time, recv_msg_cnt }
this.e.bot.fl               // 好友 Map
this.e.bot.gl               // 群 Map
this.e.bot.gml              // 群成员 Map
this.e.bot.dau              // DAU 实例
this.e.bot.callback         // 按钮回调暂存表
```

方法：

```js
this.e.bot.login()
this.e.bot.logout()
this.e.bot.pickFriend(userOpenid)
this.e.bot.pickUser          // 同 pickFriend
this.e.bot.pickMember(groupOpenid, userOpenid)
this.e.bot.pickGroup(groupOpenid)
this.e.bot.getFriendMap()
this.e.bot.getGroupMap()
this.e.bot.getSystemMsg()
this.e.bot.setGroupAddRequest(flagOrSequence, approve, reason?, block?)
this.e.bot.setGroupBan(groupOpenid, userOpenid, duration?)
this.e.bot.getMuteMemberList(groupOpenid)
this.e.bot.uploadImage(file, opts?)
```

运行态标志（不建议作为长期 API 依赖）：

```js
this.e.bot.heartbeatTimer
this.e.bot.reconnectCount
this.e.bot.isReconnecting
this.e.bot.lastHeartbeatTime
this.e.bot._heartbeatMessageListener
this.e.bot._heartbeatMessageWs
this.e.bot.tokenExpireTime
this.e.bot.tokenRefreshPromise
this.e.bot.readOnlyMode
this.e.bot.defaultWsMode
this.e.bot.gatewayRateLimitedMode
this.e.bot.gatewayNetworkFallbackMode
this.e.bot.gatewayBusyFallbackMode
this.e.bot.disabledRuntime
this.e.bot.disabledReason
```

---

## this.e.bot.sdk（qq-official-bot 实例）

稳定字段：

```js
this.e.bot.sdk.config          // { appid, secret, sandbox, timeout, maxRetry, dataDir, removeAt, delay, intents, logLevel }
this.e.bot.sdk.sessionManager
this.e.bot.sdk.request         // axios 实例（interceptor 自动带 QQBot 鉴权头）
this.e.bot.sdk.ws              // WebSocket 实例
this.e.bot.sdk.self_id
this.e.bot.sdk.nickname
this.e.bot.sdk.status
this.e.bot.sdk.logger          // trace/debug/info/mark/warn/error/fatal
```

事件方法：

```js
this.e.bot.sdk.on(event, cb)
this.e.bot.sdk.once(event, cb)
this.e.bot.sdk.off(event, cb)
this.e.bot.sdk.emit(event, ...args)
this.e.bot.sdk.start()
this.e.bot.sdk.stop()
```

官方方法：

```js
this.e.bot.sdk.getSelfInfo()
this.e.bot.sdk.uploadMedia(target_id, target_type, file_data, file_type, decode?)

this.e.bot.sdk.sendPrivateMessage(user_id, message, source?)
this.e.bot.sdk.recallPrivateMessage(user_id, message_id)
this.e.bot.sdk.sendGroupMessage(group_id, message, source?)
this.e.bot.sdk.recallGroupMessage(group_id, message_id)

// 频道（guild）
this.e.bot.sdk.getGuildList()
this.e.bot.sdk.getGuildInfo(guild_id)
this.e.bot.sdk.getGuildMessage(channel_id, message_id)
this.e.bot.sdk.getGuildMemberList(guild_id)
this.e.bot.sdk.getGuildMemberInfo(guild_id, member_id)
this.e.bot.sdk.getChannelList(guild_id)
this.e.bot.sdk.getChannelInfo(channel_id)
this.e.bot.sdk.createDirectSession(guild_id, user_id)
this.e.bot.sdk.sendDirectMessage(guild_id, message, source?)
this.e.bot.sdk.getDirectMessage(guild_id, message_id)
this.e.bot.sdk.recallDirectMessage(guild_id, message_id, hidetip?)
this.e.bot.sdk.sendGuildMessage(channel_id, message, source?)
this.e.bot.sdk.recallGuildMessage(channel_id, message_id, hidetip?)
this.e.bot.sdk.addGuildMessageReaction(channel_id, message_id, type, id)
this.e.bot.sdk.reactionGuildMessage(channel_id, message_id, type, id)
this.e.bot.sdk.deleteGuildMessageReaction(channel_id, message_id, type, id)
this.e.bot.sdk.getGuildMessageReactionMembers(channel_id, message_id, type, id)
this.e.bot.sdk.getChannelSchedules(channel_id, since?)
this.e.bot.sdk.getChannelScheduleInfo(channel_id, schedule_id)
this.e.bot.sdk.createChannelSchedule(channel_id, schedule)
this.e.bot.sdk.updateChannelSchedule(channel_id, schedule_id, schedule)
this.e.bot.sdk.deleteChannelSchedule(channel_id, schedule_id)
this.e.bot.sdk.controlChannelAudio(channel_id, audio_control)
this.e.bot.sdk.setOnlineMic(channel_id)
this.e.bot.sdk.setOfflineMic(channel_id)
this.e.bot.sdk.getChannelThreads(channel_id)
this.e.bot.sdk.getChannelThreadInfo(channel_id, thread_id)
this.e.bot.sdk.publishThread(channel_id, title, content, format?)
this.e.bot.sdk.deleteThread(channel_id, thread_id)
this.e.bot.sdk.replyAction(action_id, code?)
```

SDK 中会抛 UnsupportedMethodError 的方法（官方群/好友不支持）：

```js
this.e.bot.sdk.getGroupMemberList(group_id)   // 抛错
this.e.bot.sdk.getGroupMemberInfo(group_id, member_id)  // 抛错
this.e.bot.sdk.getFriendList()                // 抛错
```

插件额外挂到 sdk 的兼容方法：

```js
this.e.bot.sdk.pickFriend(userOpenid)
this.e.bot.sdk.getFriendInfo(userOpenid)  // 好友资料服务；无好友关系以安全状态/诊断返回
this.e.bot.sdk.pickGroup(groupOpenid)
this.e.bot.sdk.pickMember(groupOpenid, userOpenid)
this.e.bot.sdk.getSystemMsg()
this.e.bot.sdk.setGroupAddRequest(flagOrSequence, approve, reason?, block?)
this.e.bot.sdk.setGroupBan(groupOpenid, userOpenid, duration?)
this.e.bot.sdk.getMuteMemberList(groupOpenid)
this.e.bot.sdk.recallPrivateMessage(userOpenid, messageId)
this.e.bot.sdk.recallGroupMessage(groupOpenid, messageId)
```

---

## this.e.bot.sdk.sessionManager

字段：

```js
sessionManager.access_token
sessionManager.wsUrl
sessionManager.retry
sessionManager.alive
sessionManager.heartbeatInterval
sessionManager.isReconnect
sessionManager.userClose
sessionManager.sessionRecord      // { sessionID, seq }
sessionManager.heartbeatParam     // { op, d }
```

方法：

```js
sessionManager.getAccessToken()
sessionManager.getWsUrl()
sessionManager.getValidIntends()
sessionManager.start()
sessionManager.stop()
sessionManager.connect()
sessionManager.reconnectWs()
sessionManager.sendWs(msg)
sessionManager.authWs()
sessionManager.startListen()
```

---

## this.e.client

- `this.e.client` 是 bot 的兼容客户端对象（原型继承 `this.e.bot`），额外提供：

```js
this.e.client.getSystemMsg()   // 汇总所有机器人的加群申请（只轮询管理员/群主的群）
```

---

## 安全边界

以下字段包含敏感凭证，禁止出现在群消息、日志、截图、图片、外部插件、任何公开位置：

```js
this.e.bot.sdk.config.secret
this.e.bot.sdk.config.appid
this.e.bot.sdk.sessionManager.access_token
this.e.bot.sdk.request.defaults.headers.Authorization
this.e.bot.sdk.ws 的握手鉴权头
```
