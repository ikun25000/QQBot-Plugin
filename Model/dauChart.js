const palette = { total: '#2365ec', full: '#009887', at: '#cc7518', private: '#7851d6', group: '#d34781' }
const pad = n => String(n).padStart(2, '0')
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1, useGrouping: false })
const short = n => n >= 10000 ? compact.format(n) : decimal.format(n)
const coord = n => Math.round(n * 10) / 10

function scale (peak, unit) {
  if (unit === '%') return { max: 1, count: 4 }
  if (!peak) return { max: 1, count: 1 }
  const base = 10 ** Math.floor(Math.log10(peak / 5))
  const step = [1, 2, 2.5, 4, 5, 10].map(n => n * base).find(n => n * 5 >= peak) || 10 * base
  const tick = ['秒', '轮'].includes(unit) ? Math.max(.001, step) : Math.ceil(step)
  const count = Math.ceil(peak / tick)
  return { max: tick * count, count }
}

// Only closed slots are drawn. The open hour is displayed alongside the chart.
export function hourWindow (rows, dates, asOf, failed) {
  const [hour, minute] = asOf.split(':').map(Number)
  const cursor = 24 + hour
  const data = Array.from({ length: 48 }, (_, i) => {
    const date = dates[Math.floor(i / 24)], row = rows?.[i]
    return row?.date === date && row.hour === i % 24 ? row : { date, hour: i % 24, status: 'missing' }
  })
  const finished = data.slice(0, cursor)
  const partial = finished.filter(row => row.status === 'partial').length
  const missing = finished.filter(row => row.status === 'missing').length
  const note = failed ? '分时统计读取失败。' : [missing && `${missing} 个小时未采集，折线断开`, partial && `${partial} 个小时覆盖不完整，空心点表示已知值`].filter(Boolean).join('。')
  return { dates, cursor, end: cursor + minute / 60, current: minute ? data[cursor] : null, trend: finished, note }
}

export function dauChart ({ trend, series, hours, unit, color, quality, current, format }) {
  const hourly = Boolean(hours), rows = hours?.trend || trend, main = series[0].key
  const values = rows.map(row => row[main]), valid = values.filter(Number.isFinite)
  const peak = Math.max(0, ...valid), first = values.indexOf(peak)
  const peakDate = first < 0 ? undefined : hourly ? `${first < 24 ? '昨日' : '今日'} ${pad(first % 24)} 时` : rows[first].date.slice(5)
  const maxValue = series.reduce((v, { key }) => Math.max(v, ...rows.map(r => r[key]).filter(Number.isFinite)), 0)
  const { max, count } = scale(maxValue, unit)
  const height = quality ? 140 : 180, top = hourly ? (quality ? 44 : 66) : 36, bottom = height + top
  const left = hourly ? 78 : 96, right = hourly ? 510 : 494
  const x = i => coord(left + (right - left) * i / (hourly ? 48 : rows.length - 1))
  const y = v => coord(bottom - v * height / max)
  const lines = series.map(({ key, label, series }, index) => {
    const paths = [], points = []
    let segment
    for (const [i, row] of rows.entries()) {
      if (!Number.isFinite(row[key])) { segment = null; continue }
      const p = { x: x(i + (hourly ? .5 : 0)), y: y(row[key]), i, peak: !index && i === first, partial: hourly && row.status === 'partial' }
      if (!segment || (hourly && i === 24)) {
        segment = { first: p.x, path: `M${p.x} ${p.y}` }
        paths.push(segment)
      } else segment.path += ` L${p.x} ${p.y}`
      segment.last = p.x
      points.push(p)
    }
    return { index, label, series, paths, points, color: color || palette[series] }
  })
  const result = { lines, height, top: format(peak), peakDate, current, empty: !lines.some(l => l.points.length) }
  if (result.empty) return result
  const ink = lines[0].color
  const svg = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 530 ${bottom + 40}" font-family="DejaVu Sans, Noto Sans CJK SC, sans-serif" font-size="17" text-anchor="middle" fill="#526986">
    <defs><linearGradient id="a" x2="0" y2="1"><stop stop-color="${ink}" stop-opacity=".17"/><stop offset="1" stop-color="${ink}" stop-opacity=".015"/></linearGradient>
    <pattern id="future" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(36)"><rect width="8" height="8" fill="#f6f9fc"/><path d="M0 0V8" stroke="#e1e9f3" stroke-width="2"/></pattern></defs>`]
  const text = (x, y, value, attr = '') => svg.push(`<text x="${x}" y="${y}" ${attr}>${String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</text>`)
  if (hourly) {
    for (const [i, day] of hours.dates.entries()) text(x(12 + i * 24), 22, `${i ? '今日' : '昨日'} · ${day.slice(5).replace('-', '/')}`, `font-size="19" font-weight="bold" fill="${i ? ink : '#526986'}"`)
    svg.push(`<rect x="${x(hours.end)}" y="${top}" width="${right - x(hours.end)}" height="${height}" fill="url(#future)"/>`)
    if (hours.end <= 42) text(x((hours.end + 48) / 2), top + height / 2 + 6, '未到')
    svg.push(`<path d="M${x(hours.end)} ${top}V${bottom}" stroke="${ink}" stroke-dasharray="4 4" opacity=".7"/>`)
  }
  for (let i = 0; i <= count; i++) {
    const v = max * i / count, yy = y(v)
    svg.push(`<path d="M${left} ${yy}H${right}" stroke="${i ? '#d6e2f2' : '#b8c9df'}" stroke-width="1.4" ${i ? 'stroke-dasharray="5 5"' : ''}/>`)
    let tick = unit === '%' ? `${Math.round(v * 100)}%` : max < .05 ? +v.toFixed(3) : short(v)
    if (String(tick).length > 6) tick = v.toExponential(0)
    text(left - (hourly ? 15 : 37), yy + 6, tick, `text-anchor="end" font-size="${String(tick).length > 5 ? 12 : 16}"`)
  }
  const ticks = hourly ? 8 : Math.min(rows.length - 1, 6)
  for (let j = 0; j <= ticks; j++) {
    const i = hourly ? j * 6 : Math.round(j * (rows.length - 1) / ticks)
    if (hourly) svg.push(`<path d="M${x(i)} ${top}V${bottom}" stroke="${i === 24 ? '#9aadcb' : '#d6e1ef'}" ${i === 24 ? 'stroke-width="2"' : 'stroke-dasharray="3 4"'}/>`)
    text(x(i), bottom + 29, hourly ? pad(i === 48 ? 24 : i % 24) : rows[i].date.slice(5).replace('-', '/'), hourly && i === 24 ? 'font-weight="bold"' : '')
  }
  for (const line of lines) {
    for (const path of line.paths) {
      if (!line.index) svg.push(`<path d="${path.path}V${bottom}H${path.first}Z" fill="url(#a)"/>`)
      svg.push(`<path d="${path.path}" fill="none" stroke="${line.color}" stroke-width="${line.index ? 2.7 : 3.7}" stroke-dasharray="${['none', '7 5', '2 6'][line.index]}" stroke-linejoin="round" stroke-linecap="round"/>`)
    }
    for (const p of line.points) {
      const marked = p.peak || (hourly && p.i === hours.cursor - 1)
      const radius = marked ? 5 : hourly ? 2 : 4
      svg.push(`<circle cx="${p.x}" cy="${p.y}" r="${radius}" fill="${p.partial ? 'white' : line.color}" stroke="${p.partial ? line.color : 'white'}" stroke-width="${p.partial || marked ? 2 : hourly ? 0 : 1.5}"/>`)
    }
  }
  const picks = hourly ? (quality ? [] : [0, 24].map(i => {
    const day = values.slice(i, i + 24)
    const index = day.indexOf(Math.max(...day.filter(Number.isFinite)))
    return index < 0 ? -1 : index + i
  })) : rows.length === 7 ? rows.map((_, i) => i) : [first, lines[0].points.at(-1)?.i, values.indexOf(Math.min(...valid))]
  const used = []
  for (const i of picks) {
    const p = lines[0].points.find(p => p.i === i)
    if (!p) continue
    const v = values[i]
    let s = short(v)
    if (hourly) s = decimal.format(v)
    else if (unit === '%') s = `${+(v * 100).toFixed(1)}%`
    else if (v >= 1e6) s = compact.format(Math.round(v / 10000) * 10000)
    else if (v >= 1000 && v < 100000 && Number.isInteger(v)) s = String(v)
    else if (v > 0 && v < .01) s = '<0.01'
    if (s.length > (hourly ? 8 : 6)) s = v.toExponential(1)
    const size = s.length <= 4 ? 17 : s.length <= 5 ? 16 : s.length <= 6 ? 14 : 13
    const half = size * (s.length * .36 + .27)
    const xx = hourly ? Math.max(x(i < 24 ? 0 : 24) + half, Math.min(p.x, x(i < 24 ? 24 : hours.end) - half)) : p.x
    if (hourly && i >= 24 && x(hours.end) - x(24) < 2 * half) continue
    if (used.some(q => Math.abs(q.x - xx) < half + q.half && Math.abs(p.y - q.y) < 22)) continue
    used.push({ x: xx, y: p.y, half })
    text(xx, p.y - 13, s, `font-size="${size}" stroke="white" paint-order="stroke" stroke-width="4" fill="${ink}" font-weight="bold"`)
  }
  // Use an image, not a raw HTML template slot. Captions and names stay in
  // the normal escaped template. Each image has its own gradient IDs.
  result.src = 'data:image/svg+xml;base64,' + Buffer.from(svg.join('') + '</svg>').toString('base64')
  return result
}
