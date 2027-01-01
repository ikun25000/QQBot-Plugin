const hour = 3600000, day = 24 * hour
const invalid = () => { throw Error('时间范围无效。可用 1小时、7天、今天、昨天、2026-12 或 2026-12-01 2026-12-10。精确区间请用两个日期时间，如 2026-12-01T08:30 2026-12-01T18:00。') }
const calendar = /^(\d{4})-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?)?$/i

function parseDate (word, shift) {
  const match = calendar.exec(word)
  if (!match) invalid()
  const [, y, m, d = '01', h = '00', min = '00', s = '00'] = match
  const value = Date.UTC(+y, +m - 1, +d, +h, +min, +s)
  if (new Date(value).toISOString().slice(0, 19) !== `${y}-${m}-${d}T${h}:${min}:${s}`) invalid()
  return { start: value - shift, end: (match[3] ? value + day : Date.UTC(+y, +m, 1)) - shift, precise: !!match[4] }
}

// First token(s) are optional for raw search only. '--' quotes a keyword
// beginning with a date, duration or another reserved word.
export function historyInterval (input, fallback, offset = 0, now = Date.now()) {
  const shift = Math.round(Number(offset) * hour)
  const text = String(input).trim(), words = text.split(/\s+/, 2)
  let rest = text, first = words[0], start, end = now + 1
  const dateLike = word => /^\d{4}-/.test(word)
  const duration = /^(\d+)(小时|天)$/
  if (!dateLike(first) && !duration.test(first) && !['今天', '昨天', '全部'].includes(first)) {
    if (!fallback) invalid()
    first = fallback
  } else rest = text.slice(first.length).trim()
  if (duration.test(first)) {
    const [, n, unit] = duration.exec(first)
    if (!+n || !Number.isSafeInteger(+n)) invalid()
    start = now - +n * (unit === '天' ? day : hour)
  } else if (['今天', '昨天'].includes(first)) {
    const midnight = Math.floor((now + shift) / day) * day - shift
    start = first === '今天' ? midnight : midnight - day
    end = start + day
  } else if (first === '全部' && !fallback) start = 0
  else {
    const from = parseDate(first, shift)
    start = from.start
    if (dateLike(words[1])) {
      const to = parseDate(words[1], shift)
      if (from.precise !== to.precise) invalid()
      end = to.precise ? to.start : to.end
      rest = rest.slice(words[1].length).trim()
    } else if (from.precise) invalid()
    else end = from.end
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > 9999999999999) invalid()
  return { start, end, rest: fallback ? rest.replace(/^--(?:\s+|$)/, '') : rest }
}

export function historyClock (time, offset) {
  return new Date(time + Math.round(offset * hour)).toISOString().slice(0, 23).replace('T', ' ')
}
