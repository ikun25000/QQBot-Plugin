import { attachErrorContext, normalizeError, privateErrorContext, redactErrorText } from './errorLog.js'
import { isQQBotTerminalSendError } from './passiveReplies.js'

export const FILE_DOWNLOAD_STAGE = '下载网络文件'
// The summary keeps the first request's fields. Remember a terminal fallback
// separately without retaining its request or changing the public diagnostics.
const terminalFallbacks = new WeakSet()

export function isFileUploadCanceled (error) {
  return error?.name === 'AbortError' || error?.code === 'ERR_CANCELED' || error?.__CANCEL__ === true
}

export function isFileUploadResourceError (error) {
  const record = normalizeError('', error)
  return [record.code, record.err_code].some(code => [11255, 40011028].includes(Number(code)))
}

export function isTerminalFileUploadError (error) {
  return terminalFallbacks.has(error) || error?.name === 'QQBotUploadUnconfirmedError' ||
    isFileUploadCanceled(error) || error?.stage === FILE_DOWNLOAD_STAGE || isQQBotTerminalSendError(error) || isFileUploadResourceError(error)
}

// Never expose Axios config or attach a printable native cause. Reuse the first
// request's private context so SDK/logging deduplication and recovery stay intact.
export function createFileUploadError (selfId, error, stage, fallback, secrets = []) {
  const record = normalizeError(selfId, error, {}, secrets)
  const describe = (stage, record) => `${stage}：${record.message} [HTTP:${record.status || '未提供'} code:${record.code === '' ? '未提供' : record.code} err_code:${record.err_code === '' ? '未提供' : record.err_code} trace_id:${record.trace_id || '未提供'}]`
  const message = `文件上传失败（${describe(stage, record)}）${fallback ? `\n${describe(fallback.stage, normalizeError(selfId, fallback.error, {}, secrets))}` : ''}`
  const result = Object.assign(new Error(redactErrorText(message, secrets)), {
    stage, code: record.code, err_code: record.err_code, status: record.status, trace_id: record.trace_id
  })
  const context = privateErrorContext(error)
  const summary = attachErrorContext(result, context.config, context.response, secrets)
  if (fallback && isTerminalFileUploadError(fallback.error)) terminalFallbacks.add(summary)
  return summary
}
