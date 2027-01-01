import { fileURLToPath } from 'node:url'

// Open lazily: loading the plugin alone does not create a database.
export class MediaImageStore {
  constructor (openDb = async () => {
    const { default: Level } = await import('./level.js')
    const db = new Level(fileURLToPath(new URL('../db/mediaImages', import.meta.url)))
    try { await db.open({ cleanup: false }); return db } catch (error) { await db.close().catch(() => {}); throw error }
  }) {
    this.openDb = openDb
    this.writes = new Set()
  }

  async init () {
    if (this._maintenanceClosing || globalThis[Symbol.for('QQBotPlugin.maintenance')]?.sealed) throw Error('媒体存储已关闭')
    if (!this.opening) this.opening = this.openDb().catch(error => { this.opening = null; throw error })
    return this.opening
  }

  async load (appid) {
    const db = await this.init()
    let value
    try { value = await db.db.get(`app:${appid}`) } catch (error) { if (!error.notFound && error.code !== 'LEVEL_NOT_FOUND') throw error }
    return structuredClone(value || { images: {}, pending: {}, lastCleanup: null })
  }

  save (appid, state) {
    const write = this.init().then(async db => {
      const stored = structuredClone(state)
      for (const image of Object.values(stored.images || {})) delete image.preview_url
      await db.db.put(`app:${appid}`, stored)
    })
    this.writes.add(write)
    return write.finally(() => this.writes.delete(write))
  }

  async close () {
    if (this._maintenanceClosing) await Promise.all(this.writes)
    if (this.opening) await (await this.opening).close()
    this.opening = null
  }
}
