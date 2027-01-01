import fs from 'node:fs'
import { join } from 'node:path'

export function hasExistingLevel (directory) {
  if (fs.statSync(join(directory, 'CURRENT'), { throwIfNoEntry: false })) return true
  if (fs.statSync(directory, { throwIfNoEntry: false }) && fs.readdirSync(directory).some(name => /^(?:MANIFEST-|\d+\.(?:sst|ldb|log)$)/.test(name))) {
    throw Object.assign(new Error(`LevelDB 缺少 CURRENT，已保留旧库 ${directory}`), { code: 'QQBOT_LEVEL_INCOMPLETE' })
  }
  return false
}
