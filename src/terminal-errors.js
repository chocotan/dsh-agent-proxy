/** Stable wire errors so the Client can translate without parsing message text. */
export function terminalError(code, message, params = {}, status) {
  return Object.assign(new Error(message), { code, params, ...(status ? { status } : {}) })
}
export function terminalErrorRecord(error) {
  if (error && typeof error === 'object') return {
    code: error.code, params: error.params,
    message: typeof error.message === 'string' ? error.message : String(error),
  }
  return { message: String(error) }
}
export function terminalErrorText(error, t) {
  if (!error) return ''
  const record = typeof error === 'string' ? { message: error } : error
  if (typeof record.code === 'string') {
    const key = `error.${record.code}`
    const translated = t(key, record.params ?? {})
    if (translated !== key) return translated
  }
  return record.message ?? String(error)
}

/** Errors raised by a native CLI may have no structured localization fields. */
export function terminalErrorPayload(error) {
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    ...(error?.params && typeof error.params === 'object' ? { params: error.params } : {}),
  }
}
