import { getTime } from './common.js'
import { Level } from 'level'
import schedule from 'node-schedule'
import { hasExistingLevel } from './levelDirectory.js'

const CLEANUP_BATCH_SIZE = 500
// Only the midnight jobs share this queue. Explicit opens and rechecks retain
// their original completion semantics, including the per-store write fence.
let scheduledCleanup = Promise.resolve()

export default class level {
  constructor (path, { skipCleanupPrefixes = [], cacheSize, writeBufferSize } = {}) {
    if (globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('LevelDB 已关闭')
    hasExistingLevel(path)
    this.db = new Level(path, { valueEncoding: 'json', ...(cacheSize ? { cacheSize } : {}),
      ...(writeBufferSize ? { writeBufferSize } : {}) })
    this.skipCleanupPrefixes = typeof skipCleanupPrefixes === 'function' ? skipCleanupPrefixes : [...new Set(skipCleanupPrefixes)].sort()
    this.expiryWrites = Promise.resolve()
    this.setSchedule()
  }

  withExpiryWrite (work) {
    if (this.closing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.reject(Error('LevelDB 已关闭'))
    const next = this.expiryWrites.then(work)
    this.expiryWrites = next.catch(error => { if (this.closing) this.closeFailure = error })
    return next
  }

  batchWithExpiry (operations, options) {
    return this.withExpiryWrite(() => this.db.batch(operations, options))
  }

  cleanup () {
    if (this.closing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) return Promise.resolve()
    if (this.cleaning) return this.cleaning
    const stats = this.cleanupStats = { started: Date.now(), scanned: 0, removed: 0 }
    return this.cleaning = this._cleanup(stats).catch(error => {
      stats.failed = true
      throw error
    }).finally(() => {
      stats.lastAt = Date.now()
      this.cleaning = null
    })
  }

  async _cleanup (stats) {
    const today = new Date(getTime())
    const expired = value => value?.expiredTime && new Date(value.expiredTime) < today
    let deletes = []
    const flush = async () => {
      if (!deletes.length) return
      // No expiration can be renewed between the recheck and the delete batch.
      await this.withExpiryWrite(async () => {
        let values
        if (this.db.getMany && deletes.length > 2) {
          values = await this.db.getMany(deletes)
        } else {
          // Small tails and adapters without multi-get. An absent key may
          // have been removed since the iterator snapshot was created.
          values = await Promise.all(deletes.map(async key => {
            try { return await this.db.get(key) } catch (error) {
              if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error
            }
          }))
        }
        const operations = []
        for (let i = 0; i < deletes.length; i++) if (expired(values[i])) operations.push({ type: 'del', key: deletes[i] })
        if (operations.length) await this.db.batch(operations)
        stats.removed += operations.length
      })
      deletes = []
    }
    // Bounded iterators skip permanent indexes and currently active days.
    let lower = ''
    const ranges = []
    const prefixes = typeof this.skipCleanupPrefixes === 'function' ? [...this.skipCleanupPrefixes()].sort() : this.skipCleanupPrefixes
    for (const prefix of prefixes) {
      if (!prefix || prefix < lower) continue
      ranges.push({ ...(lower ? { gte: lower } : {}), lt: prefix })
      // Advance the final ASCII character to cover non-BMP suffixes too.
      const last = prefix.charCodeAt(prefix.length - 1)
      lower = last < 127 ? prefix.slice(0, -1) + String.fromCharCode(last + 1) : `${prefix}\uffff`
    }
    ranges.push(lower ? { gte: lower } : {})
    for (const range of ranges) {
      for await (const [key, value] of this.db.iterator({ ...range, fillCache: false })) {
        if (this.closing) return
        if (++stats.scanned % 512 === 0 && typeof setTimeout === 'function') {
          await new Promise(resolve => setTimeout(resolve, this.scheduled ? 4 : 0))
          if (this.closing) return
        }
        if (expired(value)) {
          deletes.push(key)
          if (deletes.length >= CLEANUP_BATCH_SIZE) await flush()
        }
      }
    }
    if (!this.closing) await flush()
  }

  setSchedule () {
    // 每天00:00删除所有过期的key
    this.job = schedule.scheduleJob('0 0 0 * * ?', () => {
      if (this.closing || this.scheduled || this.cleaning) return
      this.scheduled = true
      scheduledCleanup = scheduledCleanup.then(async () => {
        if (!this.closing) await this.cleanup()
      }).catch(error => logger.error('[QQBot-Plugin] Level 过期清理失败', error))
        .finally(() => { this.scheduled = false })
      return scheduledCleanup
    })
  }

  async open (options = {}) {
    const maintenance = globalThis[Symbol.for('QQBotPlugin.maintenance')]
    if (maintenance?.sealed || (this.closing && maintenance?.active)) throw Error('LevelDB 已关闭')
    const reopening = this.closing
    await this.db.open()
    if (reopening && this.closing) {
      this.closing = false
      this.closeFailure = undefined
      this.setSchedule()
    }
    if (options.cleanup !== false) await this.cleanup()
  }

  /**
   * 存储一个值
   * @param {string} key
   * @param {any} value
   * @param {number} time 几天之后过期(包含今天),为0时不会过期
   * @returns
   */
  async set (key, value, time = 0) {
    if (value == null) return
    let storedValue = value
    // 带过期时间的数组也需要包装，避免展开后丢失数组类型。
    if (typeof value !== 'object' || (Array.isArray(value) && time > 0)) storedValue = { __originalValue: value }

    // 如果有过期时间，则设置过期时间
    if (time > 0) storedValue = { ...storedValue, expiredTime: getTime(time - 1) }
    await this.withExpiryWrite(() => this.db.put(key, storedValue))
  }

  async get (key) {
    try {
      const value = await this.db.get(key)
      if (value == null) return null
      if (Object.hasOwn(value, '__originalValue')) return value.__originalValue
      if (value?.expiredTime) {
        const { expiredTime, ...data } = value
        return data
      }
      return value
    } catch (err) {
      // 不存在key
      if (err.notFound) {
        return null
      }
      // 其他错误
      logger.error('[QQBot-Plugin] level', err)
      return null
    }
  }

  async close () {
    this.closing = true
    try { this.job?.cancel() } catch (error) { this.closeFailure = error }
    await this.cleaning?.catch(error => { this.closeFailure = error })
    await this.expiryWrites
    await this.db.close()
    if (this.closeFailure && globalThis[Symbol.for('QQBotPlugin.maintenance')]?.active) throw this.closeFailure
  }
}
