# 在按钮应答前检查点击者

[返回首页](../README.md) · [事件对象与插件接口](events.md)

TRSS 插件可以用 `Handler.add` 注册 `QQBot.beforeInteractionAck`。适配器解析出普通按钮的命令后，在向 QQ 发送应答前调用处理器。处理器只返回应答决定，业务仍由原有的回调监听器处理。

下面的例子只接管本插件的群按钮。普通成员点击时应答 `5`，群主和管理员点击时继续原有命令分发。将示例中的账号、环境和命令前缀替换为自己的值。

```js
Handler.add({
  ns: 'example-poll',
  key: 'QQBot.beforeInteractionAck',
  priority: 500,
  fn (e, _args, reject) {
    if (e.self_id !== '111' || e.appid !== '222' || e.sandbox ||
        e.notice_type !== 'group' || !e.command.startsWith('#example-poll ')) {
      return reject()
    }
    return e.member.is_admin ? 0 : 5
  }
})
```

使用自定义键盘时也可以精确匹配 `e.button_id`。卸载时调用 `Handler.del('example-poll', 'QQBot.beforeInteractionAck')`。

## 返回值

| 处理器返回 | 官方请求的 `code` | 进入原有回调流程 |
| --- | --- | --- |
| `0` 或 `{ code: 0 }` | `0` | 是 |
| `1`、`2`、`3`、`4`、`5`、`66`、`99`，或仅包含这些 `code` 的对象 | 数字原值 | 否 |
| `{ code: 0, dispatch: false }` | `0` | 否 |
| `{ code: 66, dispatch: true }` | `66` | 是 |

`code` 只接受表中的数字，`dispatch` 可选且必须为布尔值。其余返回字段不会写入事件。`dispatch: true` 仍需通过原来的会话、使用范围、黑名单、注销和命令权限检查。

TRSS 按优先级数字从小到大调用处理器。遇到别人的按钮请用 **`return reject()`** 继续匹配。直接返回 `undefined`、`null` 或 `false` 会结束 TRSS 匹配并使用原有逻辑。没有注册或全部跳过时，原有有效按钮仍应答 `0` 并正常分发。

处理器链共用 **500 毫秒**。超时、抛错或返回无效决定时，适配器记录简短警告，应答 `1` 并停止分发。迟到的结果不会再发应答。超时无法中止已经开始的插件代码，请只做快速判定，把业务操作留给回调监听器。

## 只读快照

| 字段 | 含义 |
| --- | --- |
| `self_id`、`appid`、`sandbox` | 机器人和应用 ID 字符串、沙箱标记 |
| `notice_type`、`notice_id` | 点击场景和本次交互 ID |
| `interaction_id`、`operator_openid`、`scene` | 与 `notice_id`、`operator_id` 对应的别名和适配器归一化场景（`group`、`c2c`、`guild`） |
| `button_id`、`button_data`、`command` | 按钮 ID、原始按钮数据、实际命令。`command` 优先使用适配器缓存的回调命令 |
| `message_id` | 被点击的消息 ID，无法确定时为空字符串 |
| `operator_id`、`user_id` | 实际点击者的 OpenID 和外部账号映射前的框架 ID |
| `isMaster` | 当前机器人主人列表是否包含上述 `user_id`，不会等待 `ws.tool.findUserId` |
| `group_id`、`group_openid`、`guild_id`、`channel_id` | 框架会话 ID、事件来源群 OpenID、频道和子频道 ID，缺失时为空字符串 |
| `member.role`、`member.is_admin`、`member.is_owner` | 点击所在群的本地角色缓存。`owner` 和 `admin` 均满足 `is_admin`。非群场景、来源群缺失或角色未知时按 `member` 处理 |

快照不提供 SDK、原始事件、回复方法或可修改的成员对象。缓存角色可能滞后，业务监听器仍应独立检查权限。内置管理命令、只读丢弃、无有效命令的过期按钮及 `2001`、`2002` 配置交互保持原处理路径。

## 回执与重放

网关在同一交互的业务锁内决定应答。首次 PUT 前同步保存 `code` 和 `dispatch`，沿用原有机器人、应用、环境和会话隔离。旧回执继续使用原决定。明确拒绝后重试沿用已保存的决定，进入只读时仍可将未发出的应答改为只读拒绝。

只有官方 HTTP 200 且业务回执已确认，才允许后续分发。发送结果不明时不重复 PUT。已经确认的交互重放时只恢复未完成的本地步骤，监听器再次调用 `e.raw.reply()` 也不会发第二次应答。原来的 `e.reply()` 仍用于发送聊天消息。
