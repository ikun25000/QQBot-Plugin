// Only switch on a definite rejection of EVAL. A timeout or a broken
// connection may mean that Redis already committed the original script.
function scriptUnavailable (error) {
  return /^(?:ERR unknown command ['`"]?eval\b|NOPERM [^\n]*?\bpermissions? to run (?:the )?['`"]?eval\b|(?:ERR )?eval (?:is )?disabled\b|已禁用$)/i.test(error?.message || '')
}

function validCount (value) {
  return value === null || (/^(0|[1-9]\d*)$/.test(value) && Number(value) < Number.MAX_SAFE_INTEGER)
}

// TRSS 3.1.4 implements Redis on one SQLite connection. Its multi() commits
// successful commands even if another command fails, and has no WATCH. Use
// the driver's synchronous transaction and statements so a receipt, both
// counters and all memberships either commit together or roll back together.
async function sqliteCommit (client, { keys, arguments: args }) {
  const engine = client._engine
  if (!engine?.runInTx || !engine.ensureType || !engine.liveMeta || !Number.isInteger(client._db)) {
    throw unsupported('TRSS 内置 SQLite 驱动不支持 DAU 原子事务')
  }
  // MULTI may suspend between commands. Never join its open transaction.
  while (engine._multiLockPromise) await engine._multiLockPromise
  if (!client.isReady || engine.closed || engine.txDepth !== 0) throw Error('TRSS SQLite 暂不可写，保留待办重试')
  const db = client._db, sql = engine.stmts
  const [receipt, total, subtotal, ...sets] = keys
  const [field, mode, ...members] = args
  const inbound = subtotal !== undefined
  return engine.runInTx(() => {
    const now = Date.now()
    if (inbound) {
      engine.ensureType(db, receipt, 'hash', true, now)
      const prior = sql.hGet.get(db, receipt, field)
      if (prior) return prior.v
    } else if (engine.liveMeta(db, receipt, now)) return 0

    if (!inbound || mode === 'native') {
      for (const key of inbound ? [total, subtotal] : [total]) {
        const meta = engine.ensureType(db, key, 'string', true, now)
        const count = meta ? sql.getStr.get(db, key)?.v : null
        if (!validCount(count)) throw Error('invalid DAU count')
        sql.upsertStr.run(db, key, String(Number(count) + 1))
      }
      for (const [i, key] of sets.entries()) {
        engine.ensureType(db, key, 'set', true, now)
        sql.sInsert.run(db, key, members[i])
      }
    }
    if (inbound) {
      sql.hUpsert.run(db, receipt, field, mode)
      return mode
    }
    sql.upsertMeta.run(db, receipt, 'string', null)
    sql.upsertStr.run(db, receipt, field)
    return 1
  })
}

function unsupported (reason) {
  return Object.assign(Error(`${reason}，保留待办重试`), { code: 'DAU_UNSUPPORTED' })
}

async function commit (client, keys, args) {
  const [receipt, total, subtotal, ...sets] = keys
  const [field, mode, ...members] = args
  const inbound = subtotal !== undefined
  const increment = !inbound || mode === 'native'
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await client.watch(increment ? keys : [receipt]) !== 'OK') throw Error('Redis DAU WATCH 失败')
    const previous = inbound ? await client.hGet(receipt, field) : await client.exists(receipt)
    if (inbound ? previous !== null : previous) {
      await client.unwatch()
      return inbound ? previous : 0
    }
    const batch = []
    if (increment) {
      // EXEC does not roll back individual command errors. Check every type
      // and counter under WATCH before queuing any writes.
      const counts = inbound ? [total, subtotal] : [total]
      const values = await Promise.all([...counts.map(key => client.get(key)), ...sets.map(key => client.type(key))])
      if (!values.slice(0, counts.length).every(validCount)) throw Error('invalid DAU count')
      if (values.slice(counts.length).some(type => type !== 'none' && type !== 'set')) throw Error('invalid DAU member set')
      for (const key of counts) batch.push(['INCR', key])
      sets.forEach((key, i) => batch.push(['SADD', key, members[i]]))
    }
    batch.push(inbound ? ['HSET', receipt, field, mode] : ['SET', receipt, field])
    // node-redis normally pipelines MULTI with the writes. If ACL denies
    // MULTI, those writes would execute outside a transaction. Wait for OK.
    if (await client.sendCommand(['MULTI']) !== 'OK') throw Error('Redis DAU MULTI 失败')
    const queued = await Promise.all(batch.map(command => client.sendCommand(command)))
    if (queued.some(reply => reply !== 'QUEUED')) throw Error('Redis DAU 事务入队失败')
    const result = await client.sendCommand(['EXEC'])
    if (result === null) continue
    if (!Array.isArray(result) || result.length !== batch.length || result.some(r => r instanceof Error) ||
        result.at(-1) !== (inbound ? 1 : 'OK')) {
      throw Error('Redis DAU 事务回执异常')
    }
    return inbound ? mode : 1
  }
  throw Error('Redis DAU 事务冲突，保留待办重试')
}

// One ordered connection per DAU owner. WATCH is connection-local, so a
// reconnect between read and EXEC must fail the attempt, never replay EXEC.
export class DauRedisWriter {
  constructor (client, selfId) {
    this.client = client
    this.selfId = selfId
    this.tail = Promise.resolve()
  }

  async run (script, options) {
    if (this.client.isSqlite === true) return sqliteCommit(this.client, options)
    if (!this.transactions && typeof this.client.eval === 'function') {
      try { return await this.client.eval(script, options) } catch (error) {
        if (!scriptUnavailable(error)) throw error
      }
    }
    if (!this.transactions) {
      this.transactions = true
      globalThis.logger?.info?.(`[QQBot-Plugin] DAU Redis EVAL 不可用，改用独立连接事务 (${this.selfId})`)
    }
    return this.serial(client => commit(client, options.keys, options.arguments))
  }

  release (key, field) {
    // HDEL changes the watched daily hash, even for unrelated message IDs.
    return this.transactions ? this.serial(client => client.hDel(key, field)) : this.client.hDel(key, field)
  }

  serial (work) {
    const next = this.tail.then(async () => {
      try {
        if (!this.connection?.isReady) {
          await this.disconnect()
          if (this.retryAfter > Date.now()) throw unsupported('Redis 不支持独立 DAU 事务')
          const client = this.client.duplicate?.({ disableOfflineQueue: true, pingInterval: 0,
            socket: { ...this.client.options?.socket, reconnectStrategy: false, connectTimeout: 5000 } })
          // Some adapters count a new client as open as soon as duplicate()
          // returns. Take ownership before probing, never close the shared one.
          if (client && client !== this.client) this.connection = client
          if (!this.connection || ['watch', 'unwatch', 'sendCommand', 'on', 'connect'].some(k => typeof client[k] !== 'function')) {
            this.retryAfter = Date.now() + 30000
            throw unsupported('Redis 不支持独立 DAU 事务')
          }
          client.on('error', () => {}) // Pending commands reject on disconnect.
          await client.connect()
        }
        return await work(this.connection)
      } catch (error) {
        await this.disconnect() // Drop any unfinished WATCH before reuse.
        throw error
      }
    })
    this.tail = next.catch(() => {})
    return next
  }

  async disconnect () {
    const client = this.connection
    this.connection = null
    if (client && client.isOpen !== false) {
      if (client.destroy) await client.destroy()
      else if (client.disconnect) await client.disconnect()
      else await client.quit?.()
    }
  }

  async close () {
    await this.tail
    await this.disconnect()
  }
}
