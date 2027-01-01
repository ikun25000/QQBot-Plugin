// Only switch on a definite rejection of EVAL. A timeout or a broken
// connection may mean that Redis already committed the original script.
function scriptUnavailable (error) {
  return /^(?:ERR unknown command ['`"]?eval\b|NOPERM [^\n]*?\bpermissions? to run (?:the )?['`"]?eval\b|(?:ERR )?eval (?:is )?disabled\b|已禁用$)/i.test(error?.message || '')
}

function validCount (value) {
  return value === null || (/^(0|[1-9]\d*)$/.test(value) && Number(value) < Number.MAX_SAFE_INTEGER)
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
          const client = this.client.duplicate?.({ disableOfflineQueue: true, pingInterval: 0,
            socket: { ...this.client.options?.socket, reconnectStrategy: false, connectTimeout: 5000 } })
          if (!client || client === this.client || !client.watch || !client.sendCommand) {
            throw Error('Redis 不支持独立 DAU 事务，保留待办重试')
          }
          this.connection = client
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
    if (client?.isOpen) await (client.destroy ? client.destroy() : client.disconnect())
  }

  async close () {
    await this.tail
    await this.disconnect()
  }
}
