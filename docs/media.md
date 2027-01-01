# Markdown、图片与文件发送

[返回首页](../README.md)

[Markdown 设置](#markdown-设置) · [图床地区](#图床地区) · [官方素材](#官方素材图床与自动管理) · [发送文件](#发送文件与语音) · [文件撤回](#文件撤回示例)

## Markdown 设置

将 `机器人QQ号` 替换为数字，紧接在 `#QQBotMD` 后。例如机器人 QQ 号为 `114` 时，用 `#QQBotMD114:raw` 开启原生 Markdown。关闭时保留末尾的英文冒号。

| 操作 | 命令 |
| --- | --- |
| 使用模板 | `#QQBotMD机器人QQ号:模板ID` |
| 启用原生 Markdown | `#QQBotMD机器人QQ号:raw` |
| 关闭 Markdown | `#QQBotMD机器人QQ号:` |

## segment.txt 与帮助 raw 模式

- `segment.txt("文本")`：原生 Markdown 模式下发送普通文本；只能与 `segment.image` 组合成图文，与其他 segment 混用时不处理。
- `#qbot帮助`：每次重启后首次触发且当前不是 raw 原生 Markdown 时，默认尝试用 raw 模式发送；成功则额外发送“已自动开启原生 Markdown”提示与恢复按钮；失败回退到下次重启前不再尝试。

## 模板与后缀

全局 Markdown 开启时优先使用自定义模板。外部插件可设 `e.toQQBotMD = true` 转换单条消息，或设为 `false` 让单条消息保持原样。推荐在 `config/QQBot.yaml` 中配置模板。

```yml
customMD:
  BotQQ:
    custom_template_id: 模版id
    keys:
      - key1 # 对应的模版key名字
      - key2
      # ... 最多10个
```

也可在 `Model/template/markdownTemplate.js` 中导出模板。

```js
// params为数组,每一项为{key:string,values: ['\u200B']} // values固定为['\u200B']
export default {
  custom_template_id: '',
  params: []
}
```

要为当前机器人添加静态后缀，请在 raw 模式下依次发送 `#QQBot消息后缀 设置MD 后缀正文` 和 `#QQBot消息后缀 开启`。配置保存在 `messageSuffix.bots.<机器人QQ>`，仅附加到符合条件的群聊和私聊 Markdown 消息。插件内部命令不附加后缀。

**旧后缀迁移**。启动时保留 `mdSuffix` 和 `btnSuffix` 并在日志中提醒。旧字段已停用，动态表达式、指定模板参数和按钮不会自动迁移。请先备份 YAML，将静态文字按上一步迁移。动态内容、参数和按钮请在发送消息的插件中显式构造。核对发送效果后再手动移除旧字段。早期版本已删除的配置需从原备份找回。

用 `markdownImgScale` 设置图片缩放比例，`1` 为原尺寸，`0.5` 为缩小一半，`1.5` 为放大至原来的 1.5 倍。`sendButton: true` 允许未开启全局 Markdown 时单独发送按钮。

转发消息渲染成图片需要 `ws-plugin`。`#QQBot设置转换开启` 可配合 `#ws绑定` 使用。`Model/template/groupIncreaseMsg_default.js` 用于配置群管理者授权的入群服务通知模板。

## Markdown 引用策略

```text
#QQBot高级设置
#QQBot高级设置 Markdown回复 开启
#QQBot高级设置 Markdown回复 关闭
#QQBot高级设置 Markdown引用回复 开启
#QQBot高级设置 Markdown引用回复 关闭
#QQBot高级设置 Markdown本地链接拦截 开启
#QQBot高级设置 Markdown本地链接拦截 关闭
#QQBot高级设置 龙虾菜单
```

配置项：

```yaml
markdownReference: false
```

- 默认关闭外部 Markdown 的 `message_reference`，但保留被动回复所需的 `msg_id`。
- 开启后，外部插件可以显式发送 Markdown 引用回复。
- 所有内部 `#QQBot` 命令始终不发送 `message_reference`，不受开关影响。
- `Markdown本地链接拦截` 按机器人保存为 `bots.<机器人QQ>.markdownLocalUrlBlock`，默认开启。开启时，正文或模板参数含 `file://`、本机或内网网址可能触发 `QQBOT_MARKDOWN_LOCAL_URL`，包括异常堆栈里的本机路径。关闭后，插件允许这些内容通过 Markdown 检查，可能暴露文件路径或内网地址，QQ 侧仍可能拒收。该设置也适用于高级群欢迎、召回预览和确认。图片消息段转存、历史查询页面隐藏本机地址、链接自动转义仍各自生效。
- 龙虾相关按钮位于 `#QQBot高级设置 龙虾菜单`。模板 Markdown 整页发送配置和按钮，关闭链接自动转义时也会保留完整的配置键和代码块。普通文本、原生 Markdown 和模板 Markdown 都保留 JSON 里的网址，不会替换成二维码或扫码提示。
- 在 QQ 群内选择“按提及”或“总应答”，或使用 `#QQBot高级设置 龙虾json require_mention mention` / `always`，只修改本群的覆盖设置。私聊中修改机器人默认值。菜单和官方 2001 查询均优先显示本群配置，群 ID 保留原始大小写。
- `龙虾json` 和 `龙虾code` 的英文部分不区分大小写。开启龙虾在线后，`online_state` 支持 `online`、`offline` 和 `loading`，未指定时为 `online`。关闭开关后仍仅应答状态码，重新开启会沿用所设值。

## 链接自动转义（默认关闭，按机器人设置）

- 入口：`#QQBot其他菜单` 的“链接自动转义”状态文字，可直接点“开启/关闭”；命令为 `#QQBot链接自动转义 开启/关闭`，不带参数只查看状态。沿用插件管理权限，只操作当前 QQBot。
- 配置保存在 `config/QQBot.yaml` 的 `bots.<QQ>.messageLinkEscape`，默认 `false`。保存成功后下条消息起生效，无需再次重启；首次安装此版本仍需重启加载代码。
- 在最终 SDK 消息请求发送前，自动将正文中的 `scheme://` 补为含真实反斜杠的 `scheme:\/\/`；普通外部插件写法无需改用 `String.raw`。适用于所有协议名，不限于 mention：各类 segment 最终产生的普通文本、显式/raw Markdown、模板参数、转发节点、消息后缀及 ARK/embed 说明文字，群聊、C2C、频道和频道私信共用该机器人设置；直接通过该机器人 SDK 请求消息接口也生效。已补齐的不重复添加，部分已转义的两个斜杠补齐后保持幂等。
- 只补协议头两个斜杠前的反斜杠，不修改路径、中文、下划线、已有 `%xx` 编码或其他反斜杠。真实换行、回车、制表符继续按原发送模式排版（模板文本仍沿用 LF→CR），不变成可见的 `\n`；URL、路径或代码中的字面量 `\n` 也不全局反解。
- 不改代码块/行内代码、Markdown 图片、引用链接定义、qbotcmd 标签、按钮动作数据、图片/媒体/缩略图 URL、ARK 跳转字段、接口地址和上传请求。正常 Markdown 文字链接中的协议头属于正文补转义范围；本地未验证 QQ 各客户端的全部显示行为。
- 原有链接转二维码、合并消息转图片、图床/图片二次转换、音频 URL 补名、鉴权、权限检查及媒体上传仍按各自设置工作；本开关不关闭这些功能。模板不会再把同一段 URL/Markdown 语法拆散到不同参数后才转义，但保持原有换行处理。
- 默认二维码转换保留中文路径、中英文配对括号、文件名中的英文单引号和 `ids[]=1` 形式的查询参数。加粗标记留在正文里，竖线分隔或分别用括号包围的相邻网址会分别转换。网址与后面的说明文字之间建议留空格。自定义 `toQRCode` 正则仍按配置匹配。
- 模板键盘被明确拒绝时，单包重发会在原位置恢复自动转为按钮的网址。自动拆开的连续正文会重新拼接，独立的 `custom` 参数保留分行。已拆为多包的消息不整批重发。
- 模板的 `custom` 参数按出现顺序插入。前后的文字分开保留，图片描述和图片地址始终相邻。即时送达与审核通过的历史、TXT 导出、引用指纹均按实际投递正文生成。开启链接转义后，发言搜索也可以用原网址。字面量 `<video>`、`<image>` 和 `<audio>` 作为文本保留。
- 原“消息原样发送”菜单、命令及特殊处理已删除。旧 `messageRawSend` 不自动迁入 `messageLinkEscape`；旧字段只在后续成功保存配置的副本中清理，不会因为旧开关开启就静默启用新转义。
- 这是**主动补转义**，不是恢复 JS 源码，也不是关闭 JSON 序列化。验证以最终 JSON 解码后的消息字段含一个实际反斜杠为准，不把日志中的双反斜杠当成重复发送。

```js
// 开启 #QQBot链接自动转义 开启 后，外部插件可继续使用原来的写法。
this.e.reply(segment.markdown("(test:\/\/markdown/mention?at_type=1&at_tinyid=4018964606)"))
// JS 先得到 test://...，插件在最终请求中自动补为 test:\/\/...
// 普通换行仍使用正常字符串，不需要把整段排版改成 String.raw。
this.e.reply({ type: 'text', text: '第一行\n(test://markdown/mention?at_type=1&at_tinyid=4018964606)\n第三行' })
```

## 图床地区

`#QQBot普通设置 图床地区` 查询当前选区与最近的回退原因。插件不会识别服务器是否使用腾讯云或所在地区，请自行选择离服务器最近的地区。保存后无需重启或重连。

- `#QQBot普通设置 图床地区列表` 展示全部 18 个已通过普通图片分片和官方素材上传测试的地区。可直接发送 `#QQBot普通设置 图床地区 上海` 或 `#QQBot普通设置 图床地区 ap-shanghai`。
- `#QQBot普通设置 图床地区 清空` 取消地区选择，直接使用官方返回的原始上传地址。原「关闭」命令继续有效。两者都将当前机器人的 `bots.<QQ>.cosRegion` 保存为 `false`，刷新和重启后仍有效。清空地区不会删除任何图片或素材。
- `#QQBot普通设置 图床地区 默认` 恢复广州。新文件立即使用保存后的设置，同一文件的在途分片沿用原选择。
- 普通设置和地区菜单在原生、模板 Markdown 下都保留正文命令和键盘。纯文本显示可复制命令，是否另发按钮由 `sendButton` 控制。
- 仅对普通图片、视频、语音、文件分片和官方图片素材的适用 COS PUT 生效。地区连接失败且签名仍有效时，当前片或素材使用原地址回退，已确认的分片不重传。不额外发送消息，不强制小图分片，不改变官方素材管理、自定义图床和 `e.bot.uploadImage(file, options)` 的返回值。地区可达性与速度受实际网络影响。

## 官方素材图床与自动管理

内置图片兜底沿用 `shouldUseCosFallback`：没有注册 `QQBot.makeMarkdownImage` 自定义图床，且默认图片地址为空或为本地地址时才启用。默认首选官方素材管理，使用 `prepare → COS PUT → complete` 获取 `qqbot-media://image/v1/…`，用于 Markdown 图片；上传失败、格式不支持或图片超过 10MiB 时自动使用原有腾讯云 CI。恰好 10MiB 可使用官方素材。已有公网图片地址继续直接使用。

- 首选方式、自动清理开关和保留时间按机器人设置，默认 `official`、开启、**3 天**。也可切换为直接使用腾讯云 CI；临时回退 CI 不改变首选配置。
- 官方素材列表须返回 HTTP 200 且业务成功、分页完整，才用于核对本地库存。上传申请和完成接口只接受 HTTP 200 或 201 的成功结果；待处理或失败回包中的素材 ID 不能证明上传成功。
- 上传完成回执中的素材也须剩余有效期超过 60 秒。回执丢失或有效期不足时，重新查询官方列表，只有同名且剩余有效期超过 60 秒的素材才能确认恢复。若只找到过期或即将过期的图片，保留待核对记录并按现有规则回退 CI。
- 列表里的 `expires_at` 缺失或无效时，可按托管文件名重新认领，不据此判断素材已过期，也不直接复用。闲置时间、配额回收和引用保护规则仍然生效。
- 构造消息和上传新图前先保护该消息引用的旧素材。即使本地记录丢失，发送期间重新认领的素材也受保护。发送结束后释放保护，5 秒库存缓存不会覆盖发送成功后更新的使用时间和到期时间。
- 官方素材 HTTP 接口固定使用 `https://api.bot.qq.com`，复用当前机器人的凭据，不切换现有 API 模式或建立额外 WebSocket。预签名 PUT 不携带机器人 Authorization。
- 缓存与上传去重按 AppID、图片 SHA256 隔离，同一图片并发上传会合并为一次。官方素材文件名使用 `qqbot-managed-<sha256>.<ext>`；本地记录丢失时可按文件名从官方列表重新认领，上传前也会按该名称查询并复用，避免重复上传。腾讯云 CI 不参与该缓存，因为 CI 链接很快过期，仍按原逻辑上传。内置上传使用当前发送账号，不再向其他机器人借用官方素材引用。记录保存在独立的 `db/mediaImages`，不保存图片二进制、访问凭据或临时预览地址；预览地址只在查询详情时从官方列表临时读取。
- 查看素材详情会保留 JSON 中的原始预览地址，不刷新素材的最近使用时间。历史 raw、最近发言、发言搜索、群公告和素材详情里的链接不会自动转成二维码，避免占用翻页和正文的回复次数。普通消息的链接转换仍按配置执行。内置二维码匹配规则会保留 Markdown 图片和超链接的完整目标，即使查询参数中包含多个网址。
- 确认机器人不可用的错误码 `40012008`、`11265`、`100007` 会停止本次发送的媒体转换、重复上传和主动重发。撤回遇到 HTTP 410 或 422 时，仍须核对对应业务码、目标和最终状态。单独的 HTTP 状态不能证明撤回成功。
- 历史代码块中展示的素材地址不会刷新素材最近使用时间。发送期间仍保护有关素材。同包实际发送的图片继续计入使用时间。
- 自动清理改为上传前检查，不再运行后台定时任务。每次准备上传新图时读取官方列表（最多每 5 秒请求一次，期间复用缓存），删除本插件管理且闲置达到保留时间的素材。数量达到 90 张时按最近使用顺序尝试回收到 70 张；配额回收可能提前删除尚未闲置 3 天的可删除素材。其他工具创建的素材不参与自动清理和“清空”。
- 自动清理关闭时，官方素材达到 100/100 后按“满额策略”处理。默认 `清理最早5张`：先清理最早的 5 张，清理失败转 CI，CI 仍失败则报错。可切换为 `优先CI`：先尝试腾讯云 CI；CI 失败时强制删除本插件管理且未受保护的最早 5 张，仍失败则拒绝上传并报错。强制清理不处理其他来源、正在发送或固定配置引用的素材；可直接复用已存在的同内容素材。
- 新增按机器人配置的 Markdown 网络图片二次转换，默认关闭。关闭时公网 `http://` / `https://` 图片地址直接写入 Markdown，不再上传官方素材或腾讯云 CI；仅尽力读取一次图片尺寸，读取失败仍使用原始链接并显示 0px。本机/内网地址仍按原兜底流程处理。开启后恢复原有转存流程。注册自定义图床 Handler 时由自定义图床优先处理，此设置暂不生效。非 Markdown 图片消息始终按原方式下载上传。
- 正在发送、准备发送，以及固定配置中引用的素材受保护。发送保护持续至实际发送结束，不依赖入站预处理的 30 秒计时。切换到 CI 后仍可清理此前由插件管理的官方素材。
- 群聊主动发送、好友批量召回和主动发送开始后，确认快照中的正文和键盘引用的素材在批次间等待、保存进度和结果时也受保护。中途修改配置不会提前释放旧图。任务结束或中断后释放本次保护，删除、清理和清空仍需预览并确认。
- 批量清理以确认前的预览名单为准。预览后受保护、已消失或因中断未执行的素材计入跳过。官方已确认删除的素材只计入删除，本地保存异常会单独提示。
- 单张素材已由官方确认删除、本地记录保存失败时，命令会分别说明两项结果。可重新查看官方素材列表核对。
- 重启后通过本地上传意图和官方列表恢复管理。完成上传的结果不确定时先查询，避免重复调用非幂等的 `complete`；尚无法确定的同图上传暂用 CI。
- 官方列表中已有的素材都会在“查看”中出现。带本插件 `qqbot-managed-<sha256>` 命名的素材会被重新认领为“本插件管理”；其他工具或手工上传的素材标为“其他来源”，不会参与自动清理和“清空”，但可在详情中预览或手动删除。官方列表不提供文件哈希，因此无法对任意外部命名素材按内容去重。
- 检测到已注册的自定义图床时，仅停用内置官方素材和 CI 上传。素材设置、官方素材删除、闲置清理和清空仍可使用，自动清理会在自定义上传成功后检查官方托管素材，不触发官方配额回收。判断依据为运行时 Handler 注册状态，不根据文件是否存在；可取得加载来源时显示文件名。
- 删除失败保留记录以便下次重试；官方返回 `40035008` 视为已不存在。删除、清理和清空需要同一账号、同一操作者在 2 分钟内确认，批量确认只作用于预览时列出的素材，并重新检查保护状态。
- 关闭链接转义时，模板 Markdown 也保持图片描述与地址完整。素材保护和最近使用时间按完整地址匹配。高级欢迎、破冰、主动消息、召回和预览等直接发送也会保护正在发送的素材，确认送达后更新使用时间。审核通过后按原 AppID 补记素材使用，并为仍在五分钟有效期内的内存按钮回调绑定正式消息 ID。进程重启或回调过期后不会恢复旧按钮。高级群欢迎列表和详情分别显示已送达、待审核占用及剩余额度。
- 频道和频道私信也会在发送期间保护素材，直接送达后更新使用时间。单参数模板支持描述中嵌套或转义的方括号。高级群欢迎登记待审核后只对该事件去重，审核拒绝释放额度后，新事件按正常发送条件判断。结果未知时仍有 60 秒保护期。

从 `#QQBot其他菜单` 进入 **素材管理**。命令仅限机器人主人。

```text
#qqbot素材管理菜单
#qqbot素材管理状态
#qqbot素材管理查看
#qqbot素材管理查看 2
#qqbot素材管理详情 image_id
#qqbot素材管理删除 image_id
#qqbot素材管理清理
#qqbot素材管理清空
#qqbot素材管理切换 官方素材管理
#qqbot素材管理切换 腾讯云CI
#qqbot素材管理自动清理 开启
#qqbot素材管理自动清理 关闭
#qqbot素材管理保留时间 3天
#qqbot素材管理保留时间 72小时
#qqbot素材管理满额策略
#qqbot素材管理满额策略 CI优先
#qqbot素材管理满额策略 清理最早5张
#qqbot图片转换
#qqbot图片转换 开启
#qqbot图片转换 关闭
```

`查看` 不带页码时显示第一页，每页 10 张，一行一个可点击文件名，不再单独显示 `image_id` 或“查看详情”链接；文件名后标注其他来源或受保护状态。`详情` 在底部用 JSON 代码块展示该素材的完整记录，包括 AppID、引用、哈希、大小、有效期、使用时间和 `preview_url`；官方返回有效 https 预览地址时，还会提供“预览图片”链接按钮。指定 ID 删除可操作当前机器人名下其他来源的素材，但需要先确认；批量清理和清空只处理本插件管理的图片。保留时间支持 1～90 天，或对应的小时数。

**删除、清理和清空都先显示预览。** 删除单张图片可从详情点“删除该素材”，也可将命令中的 `image_id` 换成实际图片 ID。核对范围后，由原操作者在同一机器人、同一环境和同一对话中，于 2 分钟内点击“确认执行”，或发送本次预览生成的完整命令。命令末尾的 32 位确认编号仅本次有效。预览过期或重新发起操作后，请使用最新预览。清理和清空只会处理预览中列入范围且执行时仍符合条件的图片。

插件使用[官方素材管理接口](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html)，固定请求 `https://api.bot.qq.com`。官方文档按机器人说明配额和引用归属，未说明沙箱有独立素材库。插件按 AppID 共用素材库存缓存和发送保护。使用同一 AppID 时，切换沙箱后仍需核对要删除的图片。

菜单、素材列表、详情和删除确认中的命令提示在原生 Markdown 模式使用 `qqbot-cmd-input` 可点击输入项，其他模式保留可复制的普通命令文本，不会因行首 `#` 被 Markdown 当作标题而隐藏。加载自定义图床时，菜单仍保留设置、删除、清理和清空命令。

菜单显示自定义图床状态及可取得的来源名、内置兜底首选方式、最近实际上传/缓存命中/回退原因、官方配额、自动清理状态、满额策略、Markdown 网络图片二次转换状态和最近清理结果。自动清理部分会显示闲置保留天数、上传前检查及官方列表 5 秒冷却，以及素材达到 90/100 张时在新上传前回收至 70 张的数量阈值。腾讯云 CI 现有上传方式没有删除接口，自动管理范围为官方素材库。

离线验证：`node --test tests/media-images.test.mjs`。使用内存 API、存储和发送替身，覆盖上传参数、回退、去重、账号隔离、重启恢复、3 天清理边界、满额策略、网络图片直传、发送保护、菜单权限和删除确认；不调用真实素材接口。

## 上传图片

使用 `Bot.uploadImage` 前请确保上传插件已加载。

```js
// 网络图片
await Bot.uploadImage("https://example.com/a.png")

// 本地图片路径
await Bot.uploadImage("/root/qqbot/data/images/a.png")

// file 协议本地图片
await Bot.uploadImage("file:///root/qqbot/data/images/a.png")

// base64 图片
await Bot.uploadImage("base64://iVBORw0KGgoAAAANSUhEUgAA...")

// 图片 Buffer
const buffer = fs.readFileSync("/root/qqbot/data/images/a.png")
await Bot.uploadImage(buffer)
```

最简单写法：

```js
const image = await Bot.uploadImage("https://example.com/a.png")
```

返回：

```js
{
  url: "https://上传后的图片地址",
  width: 640,
  height: 360
}
```

如果要指定某个 QQBot 账号上传：

```js
const image = await Bot[3889000008].uploadImage("https://example.com/a.png")
```

## segment.image 用法

`segment.image(file, name?)` 是框架提供的标准图片消息段，不要求公网图片。`file` 可以是网络 URL、本地路径、`file://`、`base64://` 或 Buffer；发送时会按当前 Markdown/普通图片模式自动处理，不需要先调用 `Bot.uploadImage`。

```js
import fs from 'node:fs'

// 1. 网络图片
await this.reply(segment.image('https://example.com/a.png'))

// 2. 本地绝对路径（推荐）
await this.reply(segment.image('/root/qqbot/data/images/a.png'))

// 3. 本地相对路径：相对于机器人进程工作目录
await this.reply(segment.image('./data/images/a.png'))

// 4. file:// 本地文件
await this.reply(segment.image('file:///root/qqbot/data/images/a.png'))

// 5. Buffer
const buffer = fs.readFileSync('/root/qqbot/data/images/a.png')
await this.reply(segment.image(buffer))

// 6. base64://，不要省略协议头
await this.reply(segment.image(`base64://${buffer.toString('base64')}`))

// 7. 图文：普通字符串作为文本，图片作为 image segment
await this.reply(['图片说明', segment.image(buffer)])
```

说明：示例中的 `this.reply` 按插件运行环境也可换成 `this.e.reply` 或 `e.reply`，`segment.image` 的用法不变。

- 本地路径必须是机器人进程可读的文件；相对路径以机器人进程工作目录为基准，跨目录调用建议使用绝对路径。本地文件不需要先转成公网 URL。
- 文件、语音和 Markdown 图片兼容框架直接拼接的 `file://` 路径与标准文件 URL。字符串中含 `#`、`?`、`%` 时，优先使用去掉 `file://` 后确实存在的绝对路径。例如 `a%20b.pdf` 和 `a b.pdf` 同时存在时，字符串 `file:///tmp/a%20b.pdf` 选择前者。要明确选择后者可传 `new URL('file:///tmp/a%20b.pdf')`，URL 对象始终按标准解析一次。
- 截图、二维码、Canvas 等内存图片可直接传 Buffer，不需要先保存到磁盘或上传到图床。
- 公网图片直写 Markdown 时由 QQ 侧拉取。本机、环回地址和私有 IPv4 网段的图片请用 `segment.image` 传入。机器人需能读取图片，即使关闭 `markdownImageConvert` 也会尝试转存。图床仍返回内网地址时会报错。手写 Markdown 和模板参数里的本地链接默认在发送前拦截，可在高级设置单独切换。
- 原生 Markdown 下公网 URL 默认直接写入；开启 `markdownImageConvert` 时转存，加载自定义图床时交给自定义 Handler 处理。
- 未开启原生 Markdown 时，图片按普通消息发送，由 `qq-official-bot` 上传；本地路径、`file://`、`base64://` 和 Buffer 均可直接使用。
- 原生 Markdown 的图片说明读取 segment 的 `summary` 字段；`segment.image(file, name)` 的第二个参数 `name` 不是图片说明。需要自定义说明时使用对象写法：

```js
await this.reply({ ...segment.image(buffer), summary: '图片说明' })
```

- 原生 Markdown 的内置官方素材上传单图上限为 10MiB；超限时按现有兜底逻辑转腾讯云 CI，CI 不可用时会报错。关闭 Markdown 后仍受 QQ 官方图片接口限制。
- 加载自定义图床时，Markdown 图片交给自定义 Handler 处理；本地路径、Buffer 和 `base64://` 仍可直接传入，不要求先有公网 URL。

## 发送文件与语音

```javascript
// 1. 网络文件，自动文件名
segment.file("https://example.com/file.pdf")

// 2. 网络文件，自定义文件名；文件内容应与扩展名保持一致
segment.file("https://example.com/document.pdf", "文档.pdf")
segment.file("https://example.com/audio.mp3", "音频.mp3", 1)

// URL 查询参数不会进入文件名，以下语音文件名为 C600000VlmgY2Xlput.m4a
segment.record("https://example.com/C600000VlmgY2Xlput.m4a?guid=1&vkey=xxx")

// 3. 本地文件，绝对路径
segment.file("/root/yunzai/data/file.pdf", "文件.pdf")

// 4. 本地文件，相对路径
segment.file("./data/file.pdf", "文件.pdf")

// 5. file:// 协议本地文件
segment.file("file:///root/yunzai/data/file.pdf", "文件.pdf")

// 6. 分片上传
segment.file({
  file: "https://example.com/large.zip",
  name: "大文件.zip",
  force_chunk: 1
})

// 7. 自动选择上传方式
segment.file({
  file: "https://example.com/file.pdf",
  name: "文件.pdf"
})

// 8. Buffer 文件上传
segment.file(buffer, "文件.pdf")

```

## 文件撤回示例

### 基础用法
```javascript
// 发送文件，20秒后自动撤回
segment.file("https://example.com/file.pdf", "文档.pdf", 0, 20)

// 直接传入 HTTP 或 HTTPS URL 对象时同样保留文件名、分片和撤回参数
segment.file(new URL("https://example.com/original.pdf"), "月报.pdf", true, 30)

// 参数说明：
// 参数1: 文件URL或路径
// 参数2: 文件名
// 参数3: force_chunk (0=自动判断, 1=分片上传)
// 参数4: recall_time (撤回时间，单位：秒，0=不撤回)
```

### 更多示例
```javascript
// 1. 普通文件，60秒后撤回
segment.file("https://example.com/data.zip", "人机模块.zip", 0, 60)

// 2. 分片上传，30秒后撤回
segment.file("https://example.com/large.mp4", "视频.mp4", 1, 30)

// 3. 本地文件，120秒后撤回
segment.file("file:///data/report.xlsx", "报表.xlsx", 0, 120)
segment.file(new URL("file:///data/report.pdf"), "报告.pdf", 1, 30)

// 4. 对象形式参数
segment.file({
  file: "https://example.com/file.txt",
  name: "文本.txt",
  force_chunk: 0,
  recall_time: 45
})

// 5. 私聊网络文件（允许 URL 直传），10秒后撤回
segment.file("https://example.com/document.doc", "文档.doc", 0, 10)
```

### 注意事项
- `recall_time` 为 `0` 或不填时，不会自动撤回
- 直接送达的文件从官方发送时间起算撤回倒计时，缺少有效时间才使用本地回执时间。审核通过的文件从审核通过时起算。图文和视频发送结果的 `timestamp` 以秒为单位，原始回执保持不变。
- 直接送达和审核通过的文件都会保存撤回任务。插件重启后按原截止时间恢复，断线时等待原账号环境重新上线。临时故障会重试，明确的非群成员、目标注销或撤回超时限错误会保存失败原因并结束任务。
- 超过2分钟的消息无法撤回（QQ官方限制），机器人为管理员除外。
- 文件上传须收到成功回执。HTTP 202、明确失败或仍在处理中的响应即使含有 `file_info`，也不会继续提交消息。已确认送达的文件恢复撤回任务时仍沿用原定时间。
- 上传回包中的 `file_info` 缺失或为空白时，停止降级上传。`11244` 与嵌套失败证据同时出现时不重试上传。定时文件撤回实际发出后遇到 HTTP 202、503 或待处理回包时，最多再试一次，重启后沿用已保存的进度。离线等待和撤回回执的本地写入恢复不消耗网络重试次数。
- 上传前会核对分片数量、序号、长度和上传地址。分片可乱序返回，但必须完整覆盖文件。各阶段回包中的嵌套失败或待处理状态也会中止上传，不合并残缺文件或自动换方式重发。
- 分片上传和分片确认只接受允许的空成功响应或明确成功的回执。仅有跟踪编号、处理提示或失败说明时停止合并。
- 普通私聊网络文件在 `force_chunk` 为 `0` 或省略时优先尝试 URL 直传。设为 `1` 会跳过 URL 直传。私聊本地文件以及需要下载后上传的私聊文件使用分片上传。

## 音频错误配置

```text
#QQBot普通设置 音频错误配置菜单
#QQBot普通设置 音频错误配置 开启
#QQBot普通设置 音频错误配置 关闭
#QQBot普通设置 音频错误配置 优先文件
#QQBot普通设置 音频错误配置 优先视频
#QQBot普通设置 音频错误配置 正确文件名开启
#QQBot普通设置 音频错误配置 正确文件名关闭
```

配置项：

```yaml
audioErrorFallback: true
audioErrorFallbackPriority: file
audioCorrectFileName: true
```

- 默认启用兜底，默认文件优先；视频优先时顺序为视频再文件。
- 网络音频转文件时，正确文件名机制会在实际 URL 追加 `a=https://文件名`，解决官方 URL 直传忽略 `file_name` 的问题。
- 空白封面视频最长 20 分钟，最大 20 MiB，使用 H.264/AAC、`yuv420p`。
- 官方错误码 `40093013`（上传音频时长超过限制）会跳过其他音频上传和 Silk 重试，直接进入文件/视频兜底。
- 频控、鉴权、权限、禁言和机器人不在群等业务错误不会触发不必要的连续重试。

## 音频转换与兼容设置

- `forceSilk` 控制是否强制使用 Silk。`audioErrorFallback` 默认开启，`audioErrorFallbackPriority` 默认为 `file`，可选择优先发送文件或黑色空白画面视频。
- `audioCorrectFileName` 默认开启。网络音频转文件时，插件通过 URL 的 `a=https://正确文件名` 参数保留文件名，避免官方 URL 直传忽略 `file_name`。
- 空白封面视频最长 20 分钟且不得超过 20 MiB，使用 H.264/AAC `yuv420p`
- 官方返回 `40093013`（上传音频时长超过限制）时，跳过其他音频上传和 Silk 重试，直接进入文件/视频兜底顺序
- 旧 `#QQBot普通设置 音频错误转文件/视频 开启/关闭` 命令继续兼容，新配置统一进入 `#QQBot普通设置 音频错误配置菜单`
- 频控、鉴权、权限、机器人不在群和禁言等业务错误不会触发 Silk/文件/视频连续重试
- Silk 视频兜底先通过 `silk-wasm` 解码，再交给系统 `ffmpeg`；转换临时文件会在成功或失败后清理
- `markdownReference`，默认关闭；关闭时外部插件 Markdown 不发送 `message_reference`，但保留被动回复所需 `msg_id`
- 所有内部 `#QQBot` 命令始终不发送 `message_reference`，不受 `markdownReference` 开关影响
- `toCallback` 默认关闭。破冰和好友召回的配置分别保存在 `icebreaker` 和 `recall` 中。`fullMessageDB` 使用 `level` 存储。
