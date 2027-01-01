import axios from 'axios'
import { attachErrorContext, privateErrorContext } from './errorLog.js'
import { captureGroupResponse, inspectGroupResponse } from './groupOperationReceipt.js'
import { confirmedQQBotData, confirmedQQBotMutation } from './officialAck.js'
import { isQQBotTokenExpiredError } from './wsQuotaReader.js'

const stopped = message => Object.assign(new Error(message), { code: 'QQBOT_GROUP_NOT_SENT' })

export function createGroupSubmission (operation, selfId, group, options) {
  const queuedAt = Date.now(), maySubmit = options?.maySubmit
  const submission = {
    operation, attempts: 0, target: { operation, self_id: String(selfId), group_openid: group },
    async submit (request, path, body, check, beforeSend, claim) {
      const adapter = request.defaults?.adapter
      if (!adapter || (maySubmit !== undefined && typeof maySubmit !== 'function')) throw stopped('无法执行提交前复核')
      const data = typeof body === 'function' ? body() : body
      let failure
      try {
        const options = { adapter: async config => {
          if (submission.attempts && (submission.attempts !== 1 || !submission.evidence?.rejected ||
              !isQQBotTokenExpiredError(submission.response))) throw stopped('上次提交未确认凭证拒绝，停止重试')
          const send = axios.getAdapter(adapter, config)
          check()
          if (claim) { await claim(); check() }
          if (maySubmit) {
            const allowed = await permitted(maySubmit, submission, queuedAt, config.signal)
            if (!allowed) {
              submission.cancelled = true
              throw stopped('提交前复核未通过')
            }
          }
          check()
          config.signal?.throwIfAborted()
          if (typeof body === 'function') config.data = JSON.stringify(body())
          beforeSend?.()
          // A token rejection may re-enter this adapter. An earlier response
          // cannot settle a later attempt, including a later timeout.
          submission.attempts++
          submission.response = submission.evidence = undefined
          const capture = response => {
            submission.response = captureGroupResponse(response)
            submission.evidence = inspectGroupResponse(submission.response, submission.target)
          }
          try {
            const response = await send(config)
            capture(response)
            return response
          } catch (error) {
            capture(privateErrorContext(error).response)
            throw error
          }
        } }
        if (operation === 'recall') await request.delete(path, options)
        else await request.post(path, data, options)
      } catch (error) { failure = error }
      const { response, evidence, attempts, cancelled } = submission
      if (!attempts || cancelled) throw stopped(cancelled ? '提交前复核未通过' : failure?.message || '请求未进入传输阶段')
      if (!response || evidence.pending || evidence.matched === false) throw new Error('操作结果或回执目标未确认')
      // Always settle on the transport response, even if an interceptor later
      // lost a confirmed success or turned a failure into an empty response.
      if (evidence.rejected) throw attachErrorContext(new Error('官方拒绝操作'), undefined, response)
      if (operation === 'kick') {
        // Do not pass a contradictory failure to member reconciliation. Only
        // an explicit rejection above can establish that a user left the group.
        if (!confirmedQQBotData(response)) throw new Error('移除成员结果未确认')
        return response
      }
      if (!confirmedQQBotMutation(response)) {
        // Existing approval settlement also understands older HTTP 200
        // responses with an explicit text-only decision.
        if (operation === 'approval' && response.status === 200 && !response.data?.code && !response.data?.err_code) {
          throw attachErrorContext(new Error('审批结果需核对'), undefined, response)
        }
        throw new Error('官方操作结果未确认')
      }
      return response
    }
  }
  return submission
}

async function permitted (callback, submission, queuedAt, requestSignal) {
  const controller = new AbortController()
  const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal
  const start = Date.now(), limit = 3000
  const context = Object.freeze({ ...submission.target, member_openids: Object.freeze([...submission.target.member_openids]),
    attempt: submission.attempts + 1, queuedAt, waitedMs: Math.max(0, start - queuedAt), signal })
  let timer, abort
  try {
    if (signal.aborted) return false
    const timeout = new Promise(resolve => {
      abort = () => resolve(false)
      signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => controller.abort(), limit)
    })
    return await Promise.race([callback(context), timeout]) === true && !signal.aborted && Date.now() - start < limit
  } catch { return false } finally {
    clearTimeout(timer)
    if (abort) signal.removeEventListener('abort', abort)
  }
}
