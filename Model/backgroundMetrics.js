import { performance } from 'node:perf_hooks'

const WINDOW = 60000
const percentiles = rows => {
  if (!rows.length) return '暂无样本'
  const sorted = rows.map(row => row.value).sort((a, b) => a - b)
  const percentile = n => sorted[Math.ceil(sorted.length * n / 100) - 1].toFixed(1)
  return `P95 ${percentile(95)} / P99 ${percentile(99)} ms（${rows.length} 次）`
}

// One process-wide sampler. Keep neither message content nor user identifiers.
export function backgroundMetrics ({ now = () => performance.now(), cpu = process.cpuUsage, thread = process.threadCpuUsage, schedule = setInterval } = {}) {
  const messages = [], loop = [], usage = []
  let previous = now(), slowUntil = 0, cpuUntil = 0
  const measure = at => {
    const { user, system } = cpu()
    const last = usage.at(-1)
    if (last && (user + system - last.total) / (at - last.at) >= 850) cpuUntil = at + 2000
    let main
    if (thread) {
      try { const sample = thread(); main = sample.user + sample.system } catch { thread = null }
    }
    usage.push({ at, total: user + system, main })
    while (usage.length > 1 && usage[1].at <= at - 5 * WINDOW) usage.shift()
  }
  measure(previous)
  const timer = schedule(() => {
    const at = now(), value = Math.max(0, at - previous - 250)
    previous = at
    loop.push({ at, value })
    if (value >= 30) slowUntil = at + 2000
    if (at - usage.at(-1).at >= 1000) measure(at)
    while (loop.length && loop[0].at <= at - WINDOW) loop.shift()
  }, 250)
  timer.unref?.()
  return {
    stop: () => clearInterval(timer),
    slow: () => now() < slowUntil,
    highCpu: () => now() < cpuUntil,
    message (value) {
      const at = now()
      if (value >= 250) slowUntil = at + 2000
      messages.push({ at, value })
      if (messages.length > 4096) messages.splice(0, 512)
    },
    lines () {
      const at = now(), last = usage.at(-1)
      function average (minutes) {
        const row = usage.find(item => item.at >= last.at - minutes * WINDOW)
        const elapsed = last.at - row.at
        if (!elapsed) return '采样中'
        const span = elapsed + 1500 < minutes * WINDOW ? `（已有 ${(elapsed / 1000).toFixed(0)} 秒）` : ''
        return `${((last.total - row.total) / (elapsed * 10)).toFixed(1)}%${span}`
      }
      const first = usage.find(item => item.at >= last.at - WINDOW)
      const detail = []
      if (last.at > first.at && last.main != null && first.main != null) {
        const elapsed = last.at - first.at, main = last.main - first.main
        const other = Math.max(0, last.total - first.total - main)
        detail.push(`近 ${Math.round(elapsed / 1000)} 秒 CPU · 主线程 ${(main / elapsed / 10).toFixed(1)}% · 其他线程约 ${(other / elapsed / 10).toFixed(1)}%`)
      }
      return [`CPU 均值 · 1 分钟 ${average(1)} · 5 分钟 ${average(5)}`,
        `近 1 分钟事件循环延迟 · ${percentiles(loop)}`,
        `近 1 分钟消息处理 · ${percentiles(messages.filter(row => row.at > at - WINDOW))}`, ...detail]
    }
  }
}
