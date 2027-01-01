import { createReadStream } from 'node:fs'

const invalid = message => Object.assign(new Error(message), { code: 'QQBOT_HISTORY_IMPORT_INVALID' })

async function * tokens (file, onRead) {
  let value = '', quoted = false, escaped = false
  const stream = createReadStream(file, { encoding: 'utf8' })
  for await (const chunk of stream) {
    for (const char of chunk) {
      if (quoted) {
        value += char
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') { yield value; value = ''; quoted = false }
      } else if ('{}[],:'.includes(char) || /[ \t\r\n]/.test(char)) {
        if (value) { yield value; value = '' }
        if ('{}[],:'.includes(char)) yield char
      } else {
        value += char
        if (char === '"') quoted = true
      }
    }
    onRead?.(stream.bytesRead)
  }
  if (quoted) throw invalid('旧历史 JSON 字符串未结束')
  if (value) yield value
}

// Stream the metadata tables and individual array rows (not whole histories).
export async function * readLegacyHistoryJson (file, { flatTables = false, objectTables = [], onRead } = {}) {
  const source = tokens(file, onRead)
  let token
  const next = async () => { token = (await source.next()).value }
  const consume = async expected => { if (token !== expected) throw invalid('旧历史 JSON 结构无效'); await next() }
  const separator = async end => {
    if (token === end) return
    await consume(',')
    if (token === end) throw invalid('旧历史 JSON 包含多余的逗号')
  }
  const value = async () => {
    let text = '', depth = 0
    do {
      if (token === undefined) throw invalid('旧历史 JSON 意外结束')
      if (token === '{' || token === '[') depth++
      if (token === '}' || token === ']') depth--
      // Do not turn invalid adjacent tokens such as `1 2` into a valid number.
      text += ` ${token}`
      await next()
    } while (depth > 0)
    return JSON.parse(text)
  }
  const member = async () => {
    if (!token?.startsWith('"')) throw invalid('旧历史 JSON 键无效')
    const name = JSON.parse(token)
    await next(); await consume(':')
    return name
  }
  try {
    await next(); await consume('{')
    while (token !== '}') {
      const table = await member()
      if (flatTables && token !== '{') throw new Error('召回旧 JSON 的 Bot 数据必须是对象，已停止导入')
      if (!flatTables && (table === 'histories' || table === 'historyRaw' || objectTables.includes(table)) && token !== '{') {
        throw invalid(`旧聊天记录 ${table} 表必须是对象，已停止导入`)
      }
      if (token !== '{') await value()
      else {
        await consume('{')
        while (token !== '}') {
          const key = await member()
          if (!flatTables && table === 'histories') {
            await consume('[')
            while (token !== ']') {
              yield { table, key, row: await value() }
              await separator(']')
            }
            await consume(']')
          } else yield { table, key, row: await value() }
          await separator('}')
        }
        await consume('}')
      }
      await separator('}')
    }
    await consume('}')
    if (token !== undefined) throw invalid('旧历史 JSON 有多余内容')
  } catch (error) {
    if (error instanceof SyntaxError) throw invalid('旧历史 JSON 包含无效值')
    throw error
  } finally { await source.return() }
}
