# 群管理、加群审批与主动消息

[返回首页](../README.md)

从 `#QQBot用户管理菜单 群管菜单` 开始。群资料和公告刷新见[资料管理](contacts.md)，入群通知见[高级群欢迎](welcome.md)。

[群管菜单](#群管菜单) · [群公告查询与翻页](#群公告查询与翻页) · [加群申请系统](#加群申请系统) · [群聊主动消息](#群聊主动消息) · [禁言与兼容 API](#禁言与兼容-api)

## 群管菜单

```text
#QQBot用户管理菜单 群管菜单
```

菜单内含命令与按钮：

| 命令 | 说明 |
| --- | --- |
| `#QQBot刷新已保存群聊昵称` | 批量刷新所有已记录群的官方群名（只刷新 info），按钮“刷新所有昵称” |
| `#QQBot刷新所有群身份` | 批量刷新所有群的 bot_state（只刷新身份），按钮“刷新所有群身份” |
| `#QQBot刷新所有群` | 同时刷新 info + bot_state |
| `#QQBot刷新全量群` | 只刷新全量已记录群的 bot_state |
| `#QQBot刷新群名 群openid` | 单个群刷新官方群名 |
| `#QQBot查看机器管理 页码` | 分页展示机器人为管理员/群主的群（每页 20 个） |
| `#QQBot群人数排行 页码` | 全部缓存群按人数从多到少分页，每页 20 个，无人数显示“未知人” |
| `#QQBot查看群公告 群openid [页码]` | 查询群公告与入群须知，可从「群管菜单」选择「查看群公告」填入群 OpenID |
| `#QQBot查看群公告详情 群openid 序号` | 按列表序号查看完整正文、发布人和图片 |
| `#QQBot加群通知 开启/关闭` | 加群通知总开关 |
| `#QQBot加群通知方式` | 通知方式配置（见 A3） |

批量刷新规则：

- 同一机器人、同一类型（info / bot_state）只允许一个批量刷新队列；重复发送相同命令会拒绝并提示“已有……刷新队列正在执行，请等待完成后再试”。
- info 与 bot_state 是独立队列，可同时运行；`#QQBot刷新所有群` 同时占用两者，任一被占用即拒绝。
- `#QQBot刷新所有群` 收到有效群身份后，资料仅返回群名或仅返回人数（含 0）也会同步到联系人和用户群记录，并保留未返回的已有字段。单独刷新群名仍需收到有效群名。
- 刷新完成后更新缓存并同步运行时 `Bot.gl`，`pickGroup()` 立即看到新数据。
- 手动批量刷新和 `e.group.refreshinfo()` 使用强制调度，可跳过普通调度的 10 分钟冷却，仍复用同类在途任务并遵守请求限速。`#QQBot刷新全量群` 只处理当前账号环境的全量记录页中仍有记录的群，清空后不再按过往事件刷新。
- 手动刷新群资料、群名或群身份期间进入只读时，已入队但未完成的接口保留待办。解除只读后只恢复当前账号环境、本次在群期间仍有效的待办，不复用中断前的在途响应，也不恢复已被替代的任务。
- 入群自动刷新尚未保存完就解除只读时，群资料和机器人身份分别在待办保存后补查。并发资料回执指向同一群主时可补齐 `owner_union_openid`，更换群主后不沿用旧标识。
- 仍在等待的命令按对应待办的补查结果反馈。批量刷新分别核对本批群资料和机器人身份的回执，其他查询不会改变本批成功数，联系人同步采用最新有效资料。自动刷新首次保存待办失败时，下次触发可立即重试。
- `#QQBot刷新全量群` 中断后会重新核对全量记录。解除只读时仍在写入的待办会在写入完成后补查。全量记录或手动刷新目标读取失败时，仅保留依赖该来源的任务等待下次恢复，其他群名、身份和人数复核可独立继续。
- 单群 `#QQBot刷新群名` 与 `e.group.getGroupInfo()`、`getBotState()`、`refreshInfo()` 直接查询，不走调度冷却。单群和批量刷新群名都会在保存前复核成员状态。机器人在等待期间离群或重新入群时，旧请求不会覆盖新群资料。`e.group.info` / `getInfo()` 只读缓存。

### 群公告查询与翻页

使用 `#QQBot用户管理菜单 群管菜单` → 「查看群公告」，或直接执行以下命令。请把 `群openid` 换成实际群 OpenID，保留原大小写。

```text
#QQBot查看群公告 群openid
#QQBot查看群公告 群openid 2
#QQBot查看群公告详情 群openid 7
```

- 每页向官方请求 5 条公告。首页可能额外返回入群须知，按实际条数连续编号。置顶标识和顺序沿用官方响应。详情可切换上一条、下一条，长正文分段查看。第一段正文的所有消息包确认发送成功后，才按原顺序发送图片。发送失败、待审或结果未确认时记录中文日志，不自动重发。
- 同一连接内连续点击正在查询或发送的同一页或详情，只回复一次。切换页面后再返回，以最后一次导航为准。重连后可立即重新查询。公告和高级搜索的分页回调保留 10 分钟，旧快照失效后需要重新查询。
- 列表会预读下一页。若满页后的游标只返回空列表，当前页即为末页。确认末页后显示总页数。上页及已查询的详情复用本次列表，刷新公告从首页重新查询。
- 预读期间切换到已加载的详情后，即使预读超时，也可通过翻页重新查询该游标。
- 官方只支持游标分页。列表和详情每次最多查询 10 次，包含预读。第 10 次刚好读到目标时先展示内容，下次导航再确认是否还有下一页。尚未到达目标时，可按提示再次输入原命令继续。手动查询超过末页时显示末页。刷新首页的回复完整确认后才替换旧列表。发送失败、待审核或未确认时，原按钮和序号仍按旧列表及其原期限生效。
- 列表在进程内保留 10 分钟，最多 200 个会话，按机器人、AppID、正式或沙箱环境、操作者、对话和目标群分别保存。离群重进后需要重新查询。列表加载期间官方增删公告可能影响尚未读取的页面。

外部插件可以使用 [查询群公告列表](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_announces.get.html) 对应的 `getannounce()`。每次调用只拉取一页，默认 10 条，`limit` 可填 1～50 的整数。直接传入上次返回的游标字符串。

```js
const first = await e.group.getannounce()
if (first.next_cursor) {
  const next = await e.group.getannounce({ cursor: first.next_cursor, limit: 10 })
  console.log(next.announces.length)
}
```

返回 `{ announces, next_cursor }`，保留官方扩展字段。每条包含 `content`、`publish_time`、`pinned`、`publisher_openid`、`publisher_name`、`read_count`、`images`、`type`。`instruction` 表示入群须知，`announcement` 表示公告。游标为空表示结束。查询失败抛出异常，`11253` 表示当前机器人未开通该接口。空列表属于正常响应。

## 加群申请系统

`GROUP_JOIN_REQUEST` 映射为 `request.group.add`。保留申请来源、邀请人、机器人标记、验证留言、问答、提示信息和官方原件。带 `auto_approved` 的申请归入「已通过」，详情和通知显示自动审批策略 ID，已通过的申请不再提供审批操作。

同一账号环境、群和申请人已有较晚的人工或自动通过记录时，能按官方申请时间判定为更早的待处理申请会标为已失效，保留原件和序号。重连补发、重新拉取官方列表或重新加载本地记录时，这些申请不会再计入未读或发送审批按钮。

注意：该事件**不能被动回复消息**（官方 `event_id` 回复会报 40034027），只用于记录与审批。

### 加群申请菜单

```text
#QQBot查看加群申请
#QQBot查看加群申请 待处理 1
#QQBot查看加群申请 已通过 1
#QQBot查看加群申请 已拒绝 1
#QQBot查看加群申请 无法处理 1
#QQBot查看加群申请 已失效 1
#QQBot查看加群申请 已过期 1
#QQBot查看加群申请 全部 1
#QQBot查看加群申请详情 序号/flag
#QQBot清空加群申请
#QQBot清空加群申请确认
```

- 状态：`pending`（待处理）、`approved`（已通过）、`declined`（已拒绝）、`unprocessable`（无法处理）、`invalidated`（已失效）、`expired`（已过期）。
- 每条记录有稳定 `store_order` 序号，重启不变。审批和详情命令中的纯数字按本地序号处理；纯数字官方申请 ID 写作 `id:7`。
- 详情页展示本地审批状态和独立保存的官方网关事件原件。没有网关原件时展示已保存的官方申请资料（`official_payload`，可能合并了多次来源）。
- 已在列表查看的申请收到首次网关推送时保留已读状态。审批时官方明确返回 `120162002`，命令提示该申请已经通过。详情单列官方处理说明，只有实际拒绝才记录拒绝理由和拉黑选择。
- 普通审批与增强群管接口对 HTTP 409 使用相同的回执核对。确认该申请已通过（`120162002`）或已被处理（`40103005`）时结算记录。仅有冲突状态码、目标不符或回执自相矛盾时仍保留占用，需到 QQ 核对。
- 待处理列表页对首条提供“同意首条 / 拒绝首条”快捷按钮。上一页、下一页从本页首尾记录继续，审批或收到新申请后也能接着查看。按钮翻页显示当前条目范围，手输页码按最新列表查询。要看新申请，请刷新第一页。
- 申请列表与详情使用 Markdown 模板时保留整段正文，验证问答和原件中的下划线不会额外拆包。列表全部送达才标记本页已读。仅有本群管理权限时可返回申请菜单，具有账号管理权限时另显示群管菜单。

### 审批

```text
#QQBot审批加群 序号/flag 通过
#QQBot审批加群 序号/flag 拒绝 [理由]
#QQBot审批加群 序号/flag 拒绝并拉黑 [理由]
```

- 官方审批接口 `POST /v2/groups/{group_openid}/approval_join_request/{member_openid}`。
- 错误映射：
  - `11293` / “机器人非群成员” → 记录状态 `unprocessable`，回复“无法处理：机器人非群成员”。
  - `120162002` / `already agree` → 记录状态 `approved`，回复“已通过加群申请（官方已通过该申请）”。
- 加群申请序号属于收到申请的机器人。主人经另一机器人收到通知时，可用通知里的链接进入原机器人，在标明的 AppID 和环境中发送 `#QQBot查看加群申请详情 <序号>` 后审批。
- 加载旧记录时若发现同一机器人下的申请序号重复，该序号会停用。即使部分申请已换代、已清空或机器人已重启，旧按钮也不能审批剩下的申请。请核对官方申请 ID 后操作；纯数字 ID 使用 `id:` 前缀。
- 同一人在同一群重复申请，通过其中一条后，按申请时间将此前仍待处理、尚未开始审批的记录标为 `invalidated`。时间相同时按本地序号判断先后。任一记录缺少有效申请时间时，不用本地接收时间推断先后，也不连带作废其他申请。
- 申请人变更且列表未提供申请时间时，首次匹配的网关事件只补齐时间和去重进度，保留已有审批结果。随后收到同一申请人时间更新的申请时，按新申请处理。
- 申请列表换人、清空或重启后，仍按同一申请 ID 已核实的最晚时间排除更早的回放。原网关申请缺日期时，同一 Session 后续匹配事件补录的官方时间可用于跨 Session 恢复未执行的业务和通知，原事件保持不变。
- 如果申请列表先补齐了日期，仍需原 Session 后续有序事件确认同一申请人和时间，才能据此跨 Session 恢复业务。已处理的申请不会重复通知。
- 官方申请列表每页都须返回 HTTP 200 且业务状态正常。同一申请 ID、申请人及官方时间的跨页重复项只保留一条。分页超时、游标重复、中途失去权限、各页身份或时间冲突、申请时间早于本地已核实的官方时间时，整批中止，不保存部分列表。
- 列表或单条申请返回的群 OpenID 与请求群不符，或同一条申请的 `join_request_id`、`joinRequestId`、`flag` 互相冲突时，整批中止。同一申请人和申请 ID 的新旧官方时间都有效且新时间更晚时，分配新序号；旧审批按钮、旧清空预览和迟到的审批结果不再作用于新申请。
- 清空没有官方时间的网关申请时，保留申请人摘要及网关去重边界。原 Session 中同人、同申请 ID 的更高序号事件可补齐日期，不恢复已清空的申请。后续官方时间更晚的申请按新申请处理。
- 同一 Session 内没有官方时间的同人重复事件也不重复通知。事件中的申请人字段互相冲突时暂停审批，需重新获取官方列表核实。列表换人后清空记录，旧 Session 的同时间事件不会恢复旧申请。
- 被动事件的群 OpenID 或申请 ID 字段冲突时，不通知、不发起审批；已有同 ID 申请需通过官方列表核实。同一 Session 的重复事件会推进去重边界，原通知仍按首次事件的序号恢复。
- 同一申请人、同一申请 ID 和同一官方时间的重复事件，即使在同一 Session 中序号增加，也不重复通知或重建已清空的申请。跨 Session 出现不同申请人且时间相同或无法判断先后时，暂停该申请的审批，请重新获取官方申请列表核实。
- 旧网关申请缺少官方时间时，另一 Session 的事件即使带有时间，也无法单凭该时间判定是新申请。同人事件不重复通知，已清空的申请不恢复。
- 清空时仍在审批的记录会保留核对结果所需的信息，收到最终结果后只保留必要的去重检查点。带官方时间的网关检查点以摘要比对申请人，避免保存申请人 OpenID 明文。
- 审批、禁言、撤回和素材删除只在收到最终成功回执时报告成功。维护页面、待处理响应和仅含跟踪编号的回包不能确认成功。审批结果未确认时请先在 QQ 核对，避免重复审批。
- 加群审批会核对错误回执及其嵌套字段中的群、申请 ID、申请人和处理状态。信息冲突或旧文案含否定语义时保留本次审批占用和其他待处理申请，重启后仍需核对。群内主人审批后，即使结果提示发送失败，也不会因再次匹配账号规则而重复提交。
- 移除成员、禁言和解禁会核对回执中的群和成员标识。目标不符时保留原成员角色，不根据错误文案追加禁言更新请求。
- 清空并重新拉取同一申请后，若后续事件指向另一申请人且无法确认是更新的申请，旧序号暂停审批。请重新拉取官方列表核实申请人。
- 好友资料、移除群成员及素材列表会核对嵌套 `data` 和 `result` 中的失败或待处理状态。素材删除返回 `40035008` 时须确认素材确实不存在，HTTP 202、服务异常或仍在处理的响应会保留本地记录。
- 申请人 OpenID 大小写变化视为同一人，官方事件保留原写法。申请首次补齐官方时间时保留原审批进度。换人前的时间边界仍用于过滤迟到的旧申请。业务开始前中断时，可通过同一申请的重放继续处理和通知。
- 清空后重新拉取的申请若出现申请人字段冲突，暂停审批。审批中被清空或标为无法处理的无日期申请仍可补录日期，后续更晚的新申请获得新序号。审批回包显示待处理或 HTTP 202 时保留审批占用，不能凭错误码推断已通过。
- 已失效的群身份刷新任务不占用后续请求的限速间隔。批量刷新等待联系人写入时发生离群重进，该群计入刷新失败。

### 兼容 API

```js
this.e.client.getSystemMsg()                 // 全部机器人的申请（只轮询缓存角色为 admin/owner 的群）
Bot[xxx].getSystemMsg()                      // 单机器人
e.group.getjoinMsg() / (false) / (0)         // 仅本群已收到的被动事件
e.group.getjoinMsg(true) / (1)               // 强制请求本群 join_request_list
Bot.pickGroup(xxx).getjoinMsg(force?)        // 同 pickGroup
Bot[xxx].setGroupAddRequest(flagOrSequence, approve, reason?, block?)   // 字符串 flag 是官方 ID，数字是本地序号
this.e.bot.sdk.getSystemMsg() / setGroupAddRequest(...)       // sdk 同样挂载
```

- 普通申请查询的第一页返回 `11703` 时，刷新 `bot_state` 确认管理员身份后最多再试一次。再次返回 `11703` 时跳过该群并继续查询其他群。审批核对和翻页途中失权仍会中止整批查询。
- 官方列表先保存新申请后，首次匹配的网关事件仍会保存被动原件，派发 `request.group.add` 并按设置通知。后续重复事件沿用原去重规则。
- `getjoinMsg()` 和 `getSystemMsg()` 返回的 `flag` 为字符串，可直接回传审批。数字类型的官方原值保留在 `official_payload`。同一申请 ID 换人后，旧申请时间只用于排除迟到事件。首次补齐新申请的网关原件不会重新打开已审批的无时间申请。
- 通知等待 `request.group.add` 业务完成。若在业务回执写入后、通知入队前中断，恢复时按原环境、Session 和事件序号核对完成回执，避免抢在自动审批前通知。
- 本地无记录时只对“7 天内活跃且缓存角色为 admin/owner”的群补拉列表。

### 加群通知（默认关闭）

```text
#QQBot加群通知 开启/关闭
#QQBot加群通知方式
#QQBot加群通知方式 群内
#QQBot加群通知方式 本人私信
#QQBot加群通知方式 所有主人
```

- 加群申请通知只允许本插件的官方 QQBot 实例发送。ICQQ 和其他适配器均不接收，重试和重启后恢复的通知也遵循此限制。
- 群内（默认）优先发送到申请所在群。群不允许主动消息或明确发送失败时，转为通知官方 QQBot 的主人。
- 本人私信：每个 Bot 只绑定一个 OpenID。核对主人身份时兼容同一用户 OpenID 的大小写和本号前缀，发送时保留已绑定的写法。重新执行设置命令会将接收人替换为当前管理者，无法识别管理者时保留原设置。明确发送失败或未设置接收人时降级通知所有主人。
- 「所有主人」会通过本插件的各个官方 QQBot 分别向其主人发送。没有符合条件的账号时，不再经其他适配器转发。
- 同机器人群内、本人私信和主人通知使用原生或模板 Markdown 时，待处理申请附三排五个按钮，正文同步提供可点击指令，分别为申请详情、待处理、同意申请、拒绝申请、拒绝并拉黑。自动通过只附详情。跨机器人通知引导返回原机器人处理，不在其他机器人上审批。
- 普通文本模式开启 `sendButton` 也会附操作键盘。普通文本关闭按钮、旧 TRSS 缺少按钮支持或官方明确拒绝该消息格式时，改发可复制的完整指令。发送超时、审核中或结果未确认时不重复投递。合并转发转图的查看按钮超过五行时分包保留。
- 通知正文包含“官方原始JSON”代码块，以及字段名含 risk/warning/danger/security/fraud/abuse/blacklist 的风险相关字段代码块。
- 通知显示 `[机器人QQ]` 与 `@me` 缓存机器人名称。
- 通知为内部发送，不附加“消息后缀”配置，不走外部模板钩子。

## 群聊主动消息

```text
#QQBot普通设置 群聊主动菜单
#QQBot群聊主动菜单
#QQBot群聊主动配置
#QQBot群聊主动配置 Markdown 内容
#QQBot群聊主动配置 button JSON
#QQBot群聊主动预览
#QQBot群聊主动发送 数量
#QQBot群聊主动结果 1
#QQBot群聊主动查看可主动群 页码
```

- 只向缓存 `allow_proactive_msg === true` 的群发送，间隔 2 秒，结果按运行保存最多 100 次。
- 可主动群列表分页展示官方群名、openid、机器人角色。
- `#QQBot群聊主动预览` 在当前群聊或好友私聊中按群发配置显示正文。原生 Markdown 模式使用 Markdown 和已启用的群发按钮，模板及普通文本模式使用普通文本。预览和群发遵循相同的链接转义设置，不自动生成二维码或打开链接按钮。平台对实际群发的审核和接收结果以逐群记录为准。
- 生成群发确认页时会固定本次正文、按钮、模式和链接转义设置。之后修改链接转义不影响这一批的发送和重试。如需使用新设置，请重新发起确认。
- 平台禁止单发按钮：必须先设置消息内容才能开启按钮。

#### 发送回执与结果管理

- `40034133`、`40073001` 表示频控，`40034111` 表示当前时段禁止推送，`40073004` 表示没有主动发送权限。即使复核时群开关仍开启，也不会立即重发这条消息。
- 群禁言 `40054008`、机器人下线 `40054016`、内容被拦截 `40054017`、沙箱资源受限 `40012004`、消息过长或异常 `40034116`、`40054007`、`40054018` 也会停止本次消息重发。
- 发送结果按机器人和账号环境独立保存在 LevelDB `db/groupProactiveResults`，每个环境最多保留 100 次。启动时会迁移旧配置 `groupProactive.bots.<bot>.results` 并删除该旧字段。整批任务运行期间，审核结算会更新逐群进度和成功、失败、未确认计数。
- 逐群进度写入失败时停止发送。进度已保存但审核补查失败时，保留该群的未确认结果，继续发送后续群，并在后续结算时重试补查。
- 未标记环境的旧结果单独保留，最多 100 次，不计入正式或沙箱环境。当前 Bot 主人可在好友私聊用 `#QQBot群聊主动旧结果 1` 查看，使用列表生成的 `#QQBot群聊主动旧结果详情 <记录编号> [页码]` 查逐群结果。`#QQBot群聊主动旧结果删除 全部` 先预览，在原对话使用两分钟内有效的确认按钮。只清理预览后未变化的旧记录，保留所有已标明环境的结果。
- 旧结果详情支持列表显示的 8 位编号。编号重复时，请使用列表生成的完整详情命令。翻页和删除确认始终使用完整摘要。
- `#QQBot群聊主动发送 [数量]` 生成确认页时固定目标群、Markdown、按钮和发送模式。请在原对话使用确认按钮或确认页生成的带令牌命令，令牌 2 分钟内一次有效。同一机器人同时只允许一个发送任务，重复发起只返回当前进度，不排队。
- 发送前仍会检查群成员状态及主动发送权限。更换 AppID 或正式／沙箱环境后，请刷新群状态；旧环境的权限缓存不能用于发起发送。单群请求超时 15 秒，群间间隔 2 秒；消息已发送但本地记录失败时，不会把结果改判为发送失败。正常关停会保存已知结果，当时仍在等待响应的群记为未确认，不再发送给后续群。
- 主动发送遇到 `40034105` 先查询该群 `bot_state`。批量任务复核确认仍允许发送时，在原有两次传输上限内可重发一次；再次遇到该码只复核，不循环重发。复核确认权限关闭、机器人已离群或群已注销时更新对应状态。无接口权限、超时或缺少有效权限字段时保留旧缓存，不据此重发。结果详情分别列出发送错误码、复核错误码和实际请求次数。
- 首次发送和重发确认离群时都会结束本次在群周期，清理当前身份和成员缓存，保留历史记录。若本地写入失败，当前进程立即停止向该群发送，并在同环境恢复连接、再次确认离群或正常关闭时补写。待补写期间请先恢复存储可用性，强制终止进程会丢失尚未写入的状态。
- 群资料、身份查询或主动发送明确确认机器人失去群关系时，结束当前在群周期，旧查询不能恢复管理员身份，不伪造网关通知、邀请或 DAU。真实重新入群后恢复新周期。每日上限与权限开关独立，退群重入和手动刷新不会提前解除当日限制。
- 复核返回 HTTP 202、服务端错误或待处理状态时，即使带有 `11293`，也保留原群缓存并停止本次重发。
- `#QQBot群聊主动结果` 第 1 页会显示当前任务进度（已完成/总数、成功/失败/待发送和最近完成群），随后显示持久化历史。结果保存失败时，下次打开结果页会尝试重新保存。
- 群主动重发明确失败时，日志与结果详情均优先显示最终响应的 `err_code`，缺少时使用 `code`，兼容五位短码。
- 召回与群聊主动配置的 `Markdown 清空` 会同时清除按钮。召回、群聊主动、破冰和高级群欢迎的控制命令兼容末尾本人提及。官方同时缺少 `bot` 和提及 ID 时，需有唯一的 `is_you: true` 本人提及和唯一对应的尾标。群聊主动 `button` 的 JSON 后也可提及机器人。正文、其他用户提及和 `<@openid>` 占位符原样保留。群聊主动配置未保存时会提示检查存储或刷新外部修改的配置。
- `#QQBot群聊主动结果删除 全部` 生成确认页，使用当页按钮或带令牌命令只删除当时已保存的结果。随后新增的结果会保留。预览后如有审核通过、拒绝等记录变更，本次整批删除中止，请重新查看并确认。

```text
#QQBot群聊主动发送 [数量]
#QQBot群聊主动结果删除
#QQBot群聊主动结果删除 全部
```

## 禁言与兼容 API

```js
e.group.muteMember(userOpenid, duration?)       // 当前群禁言，duration 秒，0 解禁
Bot[xxx].setGroupBan(group_openid, user_openid, duration?)
Bot[xxx].pickGroup(x).pickMember(y).muteMember(duration?)
e.group.getMuteMemberList()                     // 禁言列表
Bot[xxx].getMuteMemberList(group_openid)
this.e.bot.sdk.setGroupBan(...) / getMuteMemberList(...)
```

- 时长范围 0~2592000 秒（30 天），按系统时间生成 RFC3339 到期时间。
- 兼容接口 `muteMember()` 仅在明确传入 `0` 或 `"0"` 时解禁。解禁先尝试 `del`，原有兼容回退使用 `update` 并将到期时间设为当前时间。负数、不足一秒的正数、非有限数和带单位的字符串会在请求前被拒绝。
- 官方限制：禁言设置 60 QPM，禁言列表 30 QPM。
- `refreshMemberRole()` 和 `getMuteMemberList()` 只采信 HTTP 200 且业务成功的响应，若返回群 OpenID 还须与请求一致。禁言列表缺少 `members` 数组时会报错，不作为空列表返回。

### 群管插件接口：群事件开关、单次禁言与身份核实

`e.bot.adapter.getGroupEventEnabled(e.self_id)` 返回指定机器人账号的「群事件」开关（布尔值）。`QQbot-manage` 的超管菜单可在开关关闭时提示手动执行 `#QQBot普通设置 群事件 开启`。此接口只读，不写配置、不自动开启群事件，也不改变事件转发逻辑。

```js
const until = new Date(Date.now() + 600_000).toISOString()
await e.group.setMemberMuteState(userOpenid, 'add', until)    // 新增禁言
await e.group.setMemberMuteState(userOpenid, 'update', until) // 修改到期时间
await e.group.setMemberMuteState(userOpenid, 'del')           // 解禁
const identity = await e.group.refreshMemberRole(userOpenid)  // { role, bot } 或 null；请求失败可能抛错
```

- 两个方法都接受完整 OpenID、当前 Bot 命名空间 ID 或有本地记录且无歧义的虚拟 ID。
- `setMemberMuteState()` 的 `add` / `update` 需要未来 30 天内的 RFC3339 到期时间，须包含有效日期、时分秒和时区。`del` 不使用到期时间。一次只提交一个操作，成功返回 `true`，失败抛错并保留官方错误码，不重试、不改用其他操作。
- `refreshMemberRole()` 仅在显式调用时请求官方群成员详情接口。仅当目标 OpenID 匹配、角色为 `member` / `admin` / `owner` 且 `bot` 是布尔值时才返回 `{ role, bot }`，不会用缓存把未知身份判为普通成员。接口未向当前 Bot 开放、请求失败或返回 `null` 时，群管插件应等待该成员发出可核实身份的群消息，不应直接踢出。`kickMember()` 不会自动查询身份。

### 外部群管插件接口 `moderation` v1

`e.group.moderation` 和 `Bot[botId].pickGroup(groupOpenid).moderation` 提供相同能力。自动操作前先检查 `api?.version >= 1`。旧版本缺少此对象时应停止自动提交并提示升级。直接给旧接口多传一个回调可能被忽略。旧接口的参数、返回值及标记已读行为保持原样。

```js
// task 由外部插件维护，绑定发起时的机器人、群、申请 ID 和申请人。
async function handleApplication (bot, task) {
  const api = bot.pickGroup(task.groupOpenid).moderation
  if (!(api?.version >= 1)) return
  const row = await api.getJoinRequest(task.flag)
  if (!row || row.status !== 'pending' || row.approval_inflight || row.auto_approved || row.bot_account !== false) return
  if (!task.revision || row.revision !== task.revision) return
  if (row.member_openid !== task.memberOpenid.toUpperCase()) return
  return api.approveJoinRequest(row.flag, {
    approve: task.approve,
    expectedRevision: task.revision,
    maySubmit: ctx => ctx.bot_account === false && task.active && !ctx.signal.aborted && Date.now() < task.deadline
  })
}
```

| 方法 | 约定 |
|---|---|
| `getJoinRequest(flag, { refresh: false } = {})` | 按官方申请 ID 查当前账号环境和本群，未找到返回 `null`。数字也按官方 ID 处理，长数字或带前导零的 ID 请用字符串。默认只查本地。`refresh: true` 严格核对官方列表全部分页，返回本次命中的一条，查询失败抛错。两种方式都不主动标记已读。 |
| `approveJoinRequest(flag, { approve, reason, block, expectedRevision, allowBot, maySubmit })` | `approve` 必须是布尔值。拒绝时可传字符串理由及布尔值 `block`。建议传任务创建时保存的 `expectedRevision`，换人、重新申请或清空后重建的旧任务会停止。 |
| `kickMember(userIdOrArray, { black: false, maySubmit } = {})` | 解析本账号成员 ID，按 OpenID 去重后最多 20 人。只有布尔值 `true` 请求同时拉黑。 |
| `setMemberMuteState(userId, { op, until, maySubmit })` | `add` / `update` 提供未来 30 天内的 RFC3339 `until`。`del` 为解禁。一次只执行指定操作，复核后还会检查到期时间。 |
| `recallMsg(messageId, { maySubmit } = {})` | 本群单条撤回。传正式消息 ID 或能唯一定位一条消息的本地引用。无法定位、引用展开多条或缺少可信传输入口时返回 `not_sent`。批量操作请逐个传正式 ID。 |
| `refreshBotState()` | 通过现有群接口限速队列独立读取本次权限，返回本次快照和合并后的群状态。 |

单条查询包含 `flag`、`join_request_id`、`sequence`、`revision`、`group_openid`、`member_openid`、`status`、`unread`、`auto_approved`、`approval_inflight`、`application_time`、`username`、`verify_info` 和 `raw`。`revision` 是不透明的申请版本，标记已读不改变版本。跨任务保存时请在**创建任务时**保存版本，执行时仍传原版本。`approval_inflight` 为真时请先核对原审批结果。

单条查询还返回 `bot_account`。`true` 表示已收到机器人标记，`false` 表示当前没有该标记。需要最新官方信息的任务可先用 `refresh: true` 查询。同一申请补齐机器人标记会改变版本。增强审批对机器人申请默认返回 `not_sent`，错误码为 `QQBOT_JOIN_BOT_APPLICANT`。核实后确需同意或拒绝时，请传 `allowBot: true` 和最新版本。排队、鉴权或复核期间身份变化会停止本次提交。

#### 发送前复核

`maySubmit` 可省略。提供时，在接口排队、鉴权和审批占用完成后执行。同步或异步返回值必须严格等于 `true`。其他返回值、异常或 3 秒超时会取消本次发送。回调只做业务有效性判断，避免等待同一队列的另一个操作。异步工作请监听 `signal`，超时后迟到的许可不会触发发送。回调结束后适配器还会复核账号、群状态和申请有效性。

回调上下文含 `operation`（`approval` / `kick` / `mute` / `recall`）、`self_id`、`group_openid`、`member_openids`、`queuedAt`、`waitedMs`、`attempt`（从 1 开始）和 `signal`。审批另有 `flag`、`revision`、`approve`、`block`、`bot_account`，踢人另有 `black`，禁言另有 `op` 和 `until`。撤回提供 `input_message_id` 和解析出的 `message_id`，`member_openids` 为空数组。明确的凭证失效可触发一次原有鉴权重试，每次重新发送均重新复核。回调可以重复执行，请勿在回调中记为已处罚。

```js
async function recallTask (bot, task) {
  const api = bot.pickGroup(task.groupOpenid).moderation
  if (typeof api?.recallMsg !== 'function') return
  return api.recallMsg(task.messageId, {
    maySubmit: ctx => task.active && ctx.message_id === task.messageId && !ctx.signal.aborted
  })
}
```

#### 结构化操作结果

审批、踢人、禁言和撤回返回 `{ ok, operation, outcome, attempts, dispatched, finalFailure, resultUnknown, targetMatched, httpStatus, code, err_code, trace_id, message }`。`attempts` 只计实际进入传输的操作请求。`dispatched` 表示至少发送过一次，包括首次明确拒绝后重试被取消的情况。以 `outcome` 决定后续动作，错误码和追踪号用于诊断。

| `outcome` | 含义和建议 |
|---|---|
| `success` | 本次目标已确认达成，`ok` 为真。 |
| `rejected` | 已核实明确拒绝或目标未达成，`finalFailure` 为真。根据官方状态处理。 |
| `cancelled` | 外部复核没有明确允许，当前尝试已取消。 |
| `not_sent` | 请求未发出，检查参数、版本、账号或本地状态。 |
| `unknown` | 原始响应不足、目标冲突、仍在处理或传输超时，先到 QQ 核对，避免自动重发。 |
| `partial` | 已踢出，拉黑有失败或结果未确认。不要重复踢人。 |

`targetMatched` 为 `true` 表示群和完整目标集合（审批还包括申请 ID）均有一致的回显，`false` 表示明确冲突，`null` 表示信息不足。官方允许的空成功回执可以确认操作成功，此时没有目标回显。`resultUnknown` 为真时需要核对未知部分。

审批结果可能包含 `status`、`alreadyApproved`、`localSaved`。`120162002` 确认官方已通过，原请求为拒绝时返回 `ok: false`、`status: 'approved'`。`localSaved: false` 提示本地保存失败。未知结果保留占用。踢出确认后有 `removed: true`，请求拉黑时另有 `blacklist.outcome`（`success` / `partial` / `failed` / `unknown`），明确失败的成员列在 `blacklist.failed`。

明确的 HTTP 409、429 拒绝会释放本次审批占用，已处理的申请仍按官方结论结算。目标不一致、仍在审核或 `ok`、`unconfirmed` 等标记互相矛盾时保留未知结果。各层拉黑失败名单不一致时，保留已确认的移除结果，`blacklist.outcome` 为 `unknown`。撤回返回实际 `message_id`，官方明确表示此前已撤回时另有 `already_recalled: true`，不计作本次成功。

#### 核实本次权限

```js
async function mayRemove (api) {
  const { ok, received, snapshot, superseded } = await api.refreshBotState()
  if (!ok || !received.member_role || !received.admin_permissions) return false
  if (superseded.includes('member_role') || superseded.includes('admin_permissions')) return false
  return ['admin', 'owner'].includes(snapshot.member_role) &&
    snapshot.admin_permissions.some(p => p.permission === 'remove_member' && p.group_authorized === true)
}
```

`received` 逐项标明本次有效返回的 `member_role`、`member_openid`、`allow_proactive_msg`、`admin_permissions` 和 `recv_msg_setting`。`snapshot` 仅含本次有效字段，`false` 和空权限数组均可明确返回。`state` 为合并历史与网关更新后的状态，`superseded` 列出被较新证据替代的快照字段。成功时 `fetchedAt` 为毫秒时间。刷新失败时 `ok: false`，本次标志全部为假，`state` 仍可能包含历史信息。账号句柄失效时应重新获取对象。插件应捕获查询异常，避免使用未核实的权限自动操作。

首次确认机器人身份时，刷新前暂存的角色通知不会被当成刷新期间的新事件。权限列表中出现重复权限项时，本次权限字段无效，保留已有权限和复核待办。

### 踢人、拉黑与虚拟 ID 兼容

```js
await e.group.kickMember(user_id)                  // 单人，只踢出
await e.group.kickMember([id1, id2], '', true)      // 多人，踢出并请求拉黑
await e.group.pickMember(user_id).kickMember()      // 选中成员，只踢出
await e.group.pickMember(user_id).kickMember('', 1) // 选中成员，踢出并请求拉黑

// e.at 的纯数字虚拟 ID 必须已有当前 Bot 的本地 OpenID 映射
await e.group.kickMember(e.at, '', true)
await e.group.pickMember(e.at).kickMember()
await e.group.muteMember(e.at, 600)
await e.group.pickMember(e.at).muteMember(600)
await e.bot.setGroupBan(e.group_id, e.at, 600)

e.group.pickMember(e.at).is_admin // 选中成员是否为管理/群主
e.group.is_admin                 // 机器人自身是否为管理/群主
```

- `group.kickMember(user_id, reason, black)` 支持单个 ID 或数组，统一转换成平台 `member_openids`。完整 OpenID、当前 Bot 命名空间 ID、已记录的虚拟 ID 可以混用，先全部解析、去重，再一次提交；去重后最多20人，空值、无效ID和超限请求直接报错，不自动拆批。
- `reason` 仅为兼容外部插件保留位置，忽略其内容，不发送给平台。只有第三个参数 `black === true` 或 `black === 1` 才要求拉黑；`kickMember(id, true)` **不会**拉黑。成员方法为 `pickMember(id).kickMember(reason, black)`，不传参数只踢出。
- 返回约定：踢出成功且未要求拉黑，返回 `true`；要求拉黑且平台明确返回失败列表为空，也返回 `true`；踢出成功但部分/全部拉黑失败，返回失败 OpenID 数组，单人也是数组。请使用 `Array.isArray(result)` 判断，不能仅用返回值真/假判断拉黑是否成功。

  ```js
  const result = await e.group.kickMember(user_id, '', true)
  if (Array.isArray(result)) {
    // 这些成员已经踢出，但拉黑失败；不要重新踢人
    console.log('拉黑失败的OpenID:', result)
  }
  ```

- 踢人失败抛出脱敏错误，保留 HTTP 状态、`code`、`err_code`、`trace_id`。若踢出成功但平台没有返回可判断的拉黑结果，抛出 `QQBOT_BLACKLIST_UNKNOWN`，提示“踢出成功，拉黑结果未确认”，不把未知当成功或失败ID。
- 使用 `/v2/groups/{group_openid}/batch_remove_members`，复用现有 Bot SDK 的鉴权、域名与环境，按现有每 Bot 队列以至少2秒间隔调度（30 QPM）。破坏性请求不自动重试，不以 `50105002` 或超时为依据自动重发；不预查成员详情、成员列表或黑名单。
- 单成员查询、禁言或移除明确返回 `40103001` 或 `40104001` 时，仅校准该成员在本群的关系及角色，不计为本次移除成功。多目标请求不能据此推断具体哪名成员离群。失效关系保留历史发言、原始事件、物理键、序号及删除审计。
- **与普通客户端踢人不同：官方机器人踢出成员后，被踢的人可能没有群通知。** 不应通过是否收到群通知判断是否踢出成功。仅在 HTTP 200、业务成功且 `remove_members_result` 为 `success` 时确认移除并清理这些成员的本群运行时缓存，即使同时拉黑失败也清理；保留好友资料、历史发言与其他群数据。
- 在明确成功的当前账号环境中，同时保存本地退群标记，成员列表和发言榜无需等待移出通知。后续真实进退群与发言仍按网关证据处理，迟到的踢人回执不覆盖已确认的重入。HTTP 回执不触发进退群通知或扣减人数；人数由官方事件及群资料查询校准。
- 踢人请求发出前已经接收的同 Session 发言或入群通知，即使在等待回执期间才处理，也不会被当成踢人后的重入。请求后更高序号的重入或新发言仍受保护。
- 更高序号的发言先于踢人成功回执到达时，保留新发言和历史次数。新发言未携带角色或名片时，成员列表和发言排行不再沿用上次在群期间的管理员身份或旧名片。
- 如果移除响应带有 `group_openid`，还须与请求群一致。群身份不符时提示结果未确认，保留成员缓存，不自动重试。
- 虚拟 ID 只反查当前 Bot 已保存的映射，独立于 `toQQUin` 开关。兼容旧字符串和新版本记录、JSON/LevelDB加载和存储迁移；找不到记录抛出 `QQBOT_MEMBER_ID_NOT_FOUND`，多个成员映射到同一虚拟 ID 则抛出 `QQBOT_MEMBER_ID_AMBIGUOUS`，必须改用完整OpenID，不猜测目标。较长数字请保持字符串，超过安全整数范围的 JavaScript `number` 会被拒绝。
- HTTP 接口实测中，真人移除成功，但响应 `add_to_member_blacklist_fail_openids` 包含该真人，表示拉黑失败；移除后再次移除、移除群主/其他机器人/本体均返回 HTTP 500、`code:50105002`、`err_code:50105002`、`处理失败，请稍后重试`。这是多个场景共用的通用失败，不能据此断定“不在群”或特定身份原因。官方权限错误 `40103011` / `40103012` 原样保留，不自动更改权限。
