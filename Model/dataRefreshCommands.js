import { commandInput } from './commandInput.js'

const entry = (text, command, parameter = '') => ({ text, command: `#QQBot${command}${parameter ? ' ' : ''}`, parameter })
const help = entry('返回帮助', '帮助')
const menu = entry('返回刷新菜单', '数据刷新菜单')
const friends = entry('查看好友', '查看所有好友 1')
const homeRows = [
  [entry('刷新所有好友', '刷新所有好友'), entry('刷新指定好友', '好友资料刷新', '用户OpenID')],
  [entry('刷新所有群', '刷新所有群'), entry('刷新群身份', '刷新所有群身份')],
  [entry('刷新群昵称', '刷新已保存群聊昵称'), entry('刷新指定群名', '刷新群名', '群OpenID')],
  [entry('刷新全量群', '刷新全量群'), entry('刷新群公告', '刷新所有群群公告')],
  [entry('更多操作', '数据刷新菜单 更多操作'), help]
]
const moreActions = [
  [entry('好友刷新进度', '好友刷新进度'), entry('取消好友刷新', '取消好友刷新')],
  [entry('指定群公告', '查看群公告', '群OpenID'), entry('公告刷新记录', '群公告刷新记录')],
  [entry('公告刷新详情', '群公告刷新详情', '任务编号'), entry('公告刷新失败', '群公告刷新失败', '任务编号')],
  [entry('重试群公告', '重试群公告刷新', '任务编号'), entry('群公告菜单', '用户管理菜单 群公告')]
]
const progressRows = [
  [entry('刷新进度', '好友刷新进度'), entry('取消刷新', '取消好友刷新')],
  [friends, menu]
]

const plainCommand = ({ command, parameter }) => command + parameter
function render (lines, rows, clickable, buttons, footer = []) {
  let keyboard
  if (clickable && buttons) {
    const keys = rows.map(row => row.map(({ text, command, parameter }) =>
      parameter ? { text, input: command } : { text, callback: command }))
    try { keyboard = buttons(...keys) } catch {} // 旧版框架没有可用的按钮时显示完整指令
  }
  if (!keyboard || typeof keyboard !== 'object') return [...lines, '', ...rows.flat().map(plainCommand), ...footer].join('\n')
  const links = rows.map(row => row.map(({ command, text, parameter }) =>
    commandInput(command, text) + (parameter ? ` ${parameter}` : '')).join('  ·  '))
  return [[...lines, '', ...links, ...footer].join('\n'), keyboard]
}

function duration (ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const seconds = Math.ceil(ms / 1000)
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60
  return `${hours ? `${hours}小时` : ''}${minutes ? `${minutes}分` : ''}${seconds % 60}秒`
}

const statusText = { preparing: '准备中', running: '进行中', paused: '已暂停', finished: '已完成', cancelled: '已取消' }
function progress (job, operation) {
  if (!job) return [operation === 'cancel' ? '当前没有可取消的好友刷新任务。' : '暂无好友刷新任务。']
  const { status, total, processed, success, absent, failed, skipped, elapsed, reason } = job
  const lines = [`好友刷新进度 · ${statusText[status]}`]
  if (operation === 'start' && job.existing) lines.push('已有好友刷新任务，本次未重复启动。')
  if (operation === 'cancel' && status !== 'cancelled') lines.push('本次未确认取消，请以任务状态为准。')
  if (reason) lines.push(reason)
  const remaining = Math.max(0, total - processed)
  const percent = total ? `（${(remaining ? Math.min(99.99, processed * 100 / total) : 100).toFixed(2)}%）` : ''
  lines.push(status === 'preparing' ? `总数统计中 · 已收录 ${total} 位好友` : `已处理 ${processed}/${total}${percent} · 未处理 ${remaining}`,
    `成功 ${success} · 无好友关系 ${absent} · 失败 ${failed} · 跳过 ${skipped}`)
  let timing = `已用时 ${duration(elapsed)}`
  if (status === 'running' || status === 'preparing') {
    const estimate = status === 'running' && processed > 0 && elapsed > 0 && remaining > 0
      ? duration(elapsed * remaining / processed) : '暂无法估算'
    timing += ` · 预计剩余 ${estimate}`
  }
  lines.push(timing, '处于冷却期或好友关系变更时可能跳过。查询失败不代表无好友关系。')
  return lines
}

const operations = { 刷新所有好友: 'start', 好友刷新进度: 'progress', 取消好友刷新: 'cancel' }
export async function handleDataRefresh ({ text, clickable, buttons, reply, action }) {
  const match = /^#q+bot(数据刷新菜单(?:\s+更多操作)?|刷新所有好友|好友刷新进度|取消好友刷新)$/i.exec(text)
  if (!match) return false
  const send = (lines, rows, footer) => reply(render(lines, rows, clickable, buttons, footer))
  const operation = operations[match[1]]
  if (operation) {
    const job = await action(operation)
    return send(progress(job, operation), progressRows)
  }
  if (match[1].endsWith('更多操作')) {
    return send([
      '数据刷新菜单 · 更多操作（2/2）',
      '指定群公告需填写群OpenID，第一页实时查询。',
      '先查看公告刷新记录，再填写任务编号查看详情、失败群或重试。'
    ], [...moreActions, [menu, help]])
  }
  return send([
    '数据刷新菜单（1/2）',
    '刷新所有好友只查当前好友列表，后台运行，同一 AppID 每秒最多 5 次。指定好友需填写用户OpenID。',
    '刷新所有群会刷新群资料和机器人身份。刷新全量群仅刷新全量记录群的机器人身份。',
    '刷新群公告会查询机器人所在群的公告。刷新指定群名需填写群OpenID。'
  ], homeRows, ['', '更多操作中的指令', ...moreActions.flat().map(plainCommand), `查看好友列表请发送 ${friends.command}`])
}
