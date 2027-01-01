import { randomBytes } from 'node:crypto'
import fs, { constants } from 'node:fs'
import { join, resolve } from 'node:path'

// The path is never supplied by a message. Keep it only in the originating
// preview, and never search the framework directory for other confirmations.
export function restoreAuthorization (root = process.cwd()) {
  root = resolve(root)
  const name = `QQBot-Restore-${randomBytes(16).toString('hex')}.confirm`
  const path = join(root, name)
  const stat = () => fs.lstatSync(path, { throwIfNoEntry: false, bigint: true })
  if (stat()) throw Error('授权文件已存在')
  const issued = Date.now(), expires = issued + 600000
  // Some filesystems truncate to seconds or have no birth time. Require both
  // modification and metadata timestamps, plus creation time when available.
  const fresh = time => {
    const earliest = time % 1000n === 0n ? Math.floor(issued / 1000) * 1000 : issued - 16
    return time >= BigInt(earliest) && time <= BigInt(Math.min(Date.now(), expires))
  }
  const valid = file => file?.isFile() && file.nlink === 1n && file.size === 0n &&
    (!file.birthtimeMs || fresh(file.birthtimeMs)) && fresh(file.mtimeMs) && fresh(file.ctimeMs)
  let state = 'pending'

  function remove () {
    let fd
    try {
      const entry = stat()
      if (!valid(entry)) return false
      fd = fs.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const same = file => valid(file) && file.dev === entry.dev && file.ino === entry.ino && file.ctimeNs === entry.ctimeNs
      if (!same(fs.fstatSync(fd, { bigint: true })) || !same(stat())) return false
      fs.unlinkSync(path)
      return fs.fstatSync(fd).nlink === 0
    } catch { return false } finally { if (fd !== undefined) fs.closeSync(fd) }
  }

  const current = (dir = process.cwd()) => state !== 'cancelled' && resolve(dir) === root && Date.now() >= issued && Date.now() < expires
  function consume (dir) {
    if (state !== 'pending' || !current(dir) || !remove()) return false
    state = 'consumed'
    return true
  }
  function cancel () {
    // Forgetting an already claimed preview must not revoke the in-flight
    // operation or touch a replacement at the same path.
    if (state !== 'pending') return
    state = 'cancelled'
    remove()
  }
  return { name, expires, current, consume, cancel }
}
