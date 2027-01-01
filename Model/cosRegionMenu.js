import { commandInput } from './commandInput.js'
import { cosRegionLabel, cosRegions, lastCosUpload, parseCosRegion } from './cosRegion.js'

const back = '#QQBot普通设置'
const prefix = `${back} 图床地区`
const list = `${prefix}列表`
const choices = Object.entries(cosRegions)
const tip = '本插件不会自动判断你的服务器是否使用腾讯云，也不会识别服务器所在地区。请自行查看服务器所在地区，然后选择离服务器最近的图床地区。'

export function cosRegionPages (value, runtime, clickable, requestedPage) {
  const current = parseCosRegion(value) ?? cosRegions.广州
  const title = `当前地区：${cosRegionLabel(current)}`
  const cmd = (command, label) => commandInput(command, label, clickable)
  const clear = `${prefix} 清空`
  const footer = [cmd(`${prefix} 默认`, '恢复默认'), cmd(clear, '清空（使用原始地址）'), cmd(`${prefix} 关闭`, '关闭地区上传'), cmd(back, '返回普通设置')]
  const home = { text: '返回', callback: back }
  if (requestedPage === undefined) {
    const recent = lastCosUpload(runtime)
    const text = [title, tip, `最近上传方式：${recent?.method || '暂无记录'}`, `回退原因：${recent?.reason || '无'}`,
      `可选地区：${Object.keys(cosRegions).join('、')}`, cmd(list, '查看地区列表'), ...footer].join('\n\n')
    return [{ text, rows: [
      [{ text: '地区列表', callback: list }, { text: '恢复默认', callback: `${prefix} 默认` }],
      [{ text: '清空', callback: clear }, { text: '关闭地区', callback: `${prefix} 关闭` }],
      [home]
    ] }]
  }

  const pageCount = Math.ceil(choices.length / 8)
  const page = Math.min(pageCount, Math.max(1, requestedPage || 1))
  const start = (page - 1) * 8
  const rows = []
  for (let i = start; i < Math.min(start + 8, choices.length); i += 2) {
    rows.push(choices.slice(i, i + 2).map(([text]) => ({ text, callback: `${prefix} ${text}` })))
  }
  const nav = []
  if (page > 1) nav.push({ text: '上一页', callback: `${list} ${page - 1}` })
  if (page < pageCount) nav.push({ text: '下一页', callback: `${list} ${page + 1}` })
  if (nav.length < 2) nav.push(home)
  rows.push(nav)

  // The list always includes all verified choices. Only the keyboard pages.
  const header = `${title}\n可选数量：${choices.length}，保存后立即生效`
  const pages = []
  const lines = choices.map(([name, code]) => `${name} ${code}${code === current ? '【当前】' : ''} ${cmd(`${prefix} ${name}`, '切换')}`)
  if (clickable) footer.push(`地区按钮第 ${page}/${pageCount} 页`)
  // Leave the controls together with the last group of choices.
  const halfway = Math.ceil(lines.length / 2)
  const split = Buffer.byteLength([header, ...lines, ...footer].join('\n\n')) > 1900
  if (split) pages.push({ text: [header, ...lines.splice(0, halfway)].join('\n\n'), rows: [] })
  pages.push({ text: [header, ...lines, ...footer].join('\n\n'), rows })
  return pages
}
