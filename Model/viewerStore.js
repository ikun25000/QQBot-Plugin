import { readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const valid = id => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id)

// Every grant belongs to one [selfId, AppID, sandbox] tuple. Publish it only
// after the replacement file is durable. A corrupt file must never be reset.
export function createViewerStore (root = join(process.cwd(), 'data', 'QQBotBackup')) {
  const file = join(root, 'viewers.json')
  let state, queue = Promise.resolve()
  function load () {
    if (state) return state
    let data
    try { data = JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      data = { version: 1, scopes: {} }
    }
    if (data?.version !== 1 || !data.scopes || typeof data.scopes !== 'object' || Array.isArray(data.scopes) ||
        !Object.values(data.scopes).every(list => Array.isArray(list) && list.every(valid))) throw Error('查看员文件格式异常')
    state = data
    return data
  }
  function list (scope) { return [...(load().scopes[scope] || [])] }
  function has (scope, operator) {
    try { return Boolean(scope && valid(operator) && load().scopes[scope]?.includes(operator.toUpperCase())) } catch { return false }
  }
  function set (scope, operator, enabled, current) {
    const maintenance = globalThis[Symbol.for('QQBotPlugin.maintenance')]
    if (maintenance?.active || maintenance?.sealed) return Promise.reject(Error('维护期间不能修改查看员'))
    const task = queue.then(async () => {
      if (!scope || !valid(operator) || !current()) throw Error('授权信息已变化')
      const users = new Set(list(scope)), id = operator.toUpperCase()
      if (users.has(id) === enabled) return false
      if (enabled) users.add(id)
      else users.delete(id)
      const next = { version: 1, scopes: { ...load().scopes, [scope]: [...users].sort() } }
      await mkdir(root, { recursive: true, mode: 0o700 })
      const temp = file + '.' + randomUUID()
      try {
        const out = await open(temp, 'wx', 0o600)
        try { await out.writeFile(JSON.stringify(next)); await out.sync() } finally { await out.close() }
        if (!current()) throw Error('授权信息已变化')
        await rename(temp, file)
        state = next
        if (process.platform !== 'win32') {
          const dir = await open(root, 'r')
          try { await dir.sync() } finally { await dir.close() }
        }
        return true
      } finally { await rm(temp, { force: true }) }
    })
    queue = task.catch(() => {})
    return task
  }
  return { has, set, list, flush: () => queue }
}

export const viewers = createViewerStore()
