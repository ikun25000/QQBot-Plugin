import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'

// A whole number of base64 triples, with bounded work per event loop turn.
const windowSize = 1024 * 1024 - 1
const prefixSize = 10002432

async function readExactly (handle, buffer, position) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesRead) throw new Error('上传期间文件长度发生变化')
    offset += bytesRead
  }
}

// The caller owns the handle (or read-only Buffer) until upload and any
// fallback have finished. Never reopen the filename between passes.
export class UploadSource {
  constructor (buffer, handle, info) {
    this.buffer = buffer
    this.handle = handle
    this.info = info
    this.size = buffer ? buffer.length : Number(info.size)
    if (handle) this.scratch = Buffer.allocUnsafe(Math.min(windowSize, this.size))
  }

  async checkFile () {
    if (!this.handle) return
    const now = await this.handle.stat({ bigint: true })
    if (now.size !== this.info.size || now.mtimeNs !== this.info.mtimeNs || now.ctimeNs !== this.info.ctimeNs) {
      throw new Error('上传期间文件发生变化')
    }
  }

  async header () {
    if (this.buffer) return this.buffer.subarray(0, 16)
    const header = this.scratch.subarray(0, 16)
    await readExactly(this.handle, header, 0)
    return header
  }

  async scan (consume) {
    for (let start = 0; start < this.size; start += windowSize) {
      const end = Math.min(start + windowSize, this.size)
      if (this.buffer) {
        if (start) await setImmediate()
        consume(this.buffer.subarray(start, end), start)
      } else {
        const view = this.scratch.subarray(0, end - start)
        await readExactly(this.handle, view, start)
        consume(view, start)
      }
    }
    await this.checkFile()
  }

  async digests () {
    const md5 = createHash('md5'), sha1 = createHash('sha1')
    const prefix = this.size > prefixSize && createHash('md5')
    await this.scan((view, start) => {
      md5.update(view)
      sha1.update(view)
      if (prefix && start < prefixSize) prefix.update(view.subarray(0, prefixSize - start))
    })
    const full = md5.digest('hex')
    return { md5: full, sha1: sha1.digest('hex'), md5_10m: prefix ? prefix.digest('hex') : full }
  }

  async base64 () {
    let result = ''
    await this.scan(view => { result += view.toString('base64') })
    return result
  }

  // Only reuse storage after the preceding PUT (including any regional
  // fallback) and its part confirmation have both settled.
  async part (start, end) {
    const size = end - start
    if (this.handle && this.scratch.length < size) this.scratch = Buffer.allocUnsafe(size)
    const bytes = this.buffer ? this.buffer.subarray(start, end) : this.scratch.subarray(0, size)
    const md5 = createHash('md5')
    // Only one digest here, so process up to 2 MiB per turn.
    const step = 2 * 1024 * 1024
    for (let offset = 0; offset < size; offset += step) {
      const view = bytes.subarray(offset, offset + step)
      if (this.handle) await readExactly(this.handle, view, start + offset)
      else if (offset || start) await setImmediate()
      md5.update(view)
    }
    await this.checkFile()
    return { bytes, md5: md5.digest('hex') }
  }
}
