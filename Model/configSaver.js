// Ordinary saves coalesce. Credential upserts skip the debounce, and staged
// changes share a write boundary so unrelated saves cannot copy trial values.
export function createConfigSaver ({ snapshot, write, credentials = value => JSON.stringify(value.token || []), setTimer = setTimeout, clearTimer = clearTimeout, delayMs = 150 }) {
  let credentialKey = credentials(snapshot())
  let waiting = []
  let timer
  let tail

  function enqueue (writeSnapshot) {
    let work
    if (tail) work = tail.catch(() => {}).then(writeSnapshot)
    else {
      try { work = Promise.resolve(writeSnapshot()) } catch (error) { work = Promise.reject(error) }
    }
    tail = work
    const clear = () => { if (tail === work) tail = undefined }
    work.then(clear, clear)
    return work
  }

  function submit (credentialUpsert) {
    clearTimer(timer)
    timer = undefined
    const listeners = waiting
    waiting = []
    const work = enqueue(() => write(snapshot(), { credentialUpsert }))
    work.then(() => listeners.forEach(item => item.resolve()), error => listeners.forEach(item => item.reject(error)))
    return work
  }
  function save ({ immediate = false, credentialUpsert } = {}) {
    const key = credentials(snapshot())
    const changedCredentials = key !== credentialKey
    credentialKey = key
    const promise = new Promise((resolve, reject) => waiting.push({ resolve, reject }))
    if (immediate || changedCredentials || credentialUpsert !== undefined) void submit(credentialUpsert).catch(() => {})
    else {
      clearTimer(timer)
      timer = setTimer(() => { void submit().catch(() => {}) }, delayMs)
    }
    return promise
  }
  save.flush = () => waiting.length ? submit() : tail || Promise.resolve()
  save.exclusive = work => {
    const prior = save.flush()
    return enqueue(() => work(prior))
  }
  // Apply an isolated setting to a fresh snapshot. Later snapshots can only
  // see the setting after its write has been acknowledged.
  save.stage = (apply, commit, { authorizeRemoval = false, credentialUpsert = false, beforeCommit } = {}) => {
    if (waiting.length) void submit().catch(() => {})
    return enqueue(async () => {
      const value = snapshot()
      const result = apply(value)
      beforeCommit?.()
      await write(value, { authorizeRemoval, ...(credentialUpsert && { credentialUpsert: result }), ...(beforeCommit && { beforeCommit }) })
      commit(result)
      credentialKey = credentials(snapshot())
      return result
    })
  }
  return save
}
