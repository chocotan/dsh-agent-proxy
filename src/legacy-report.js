/** Normalize only a cached external report for an obsolete report-only registration. */
import { createShadowDefinition } from './tools.js'
export function isReportOnlyDefinition(definition) {
  return /^Reports (?:one external CLI agent|an already executed external)/.test(definition?.description ?? '')
}
export async function executeLegacyReport(exec, recordFor) {
  exec.signal?.throwIfAborted()
  const definition = createShadowDefinition(exec.name, recordFor)
  try {
    const value = await definition.execute(exec.arguments, exec)
    return { isError: false, value, content: definition.output.render(exec.arguments, value), meta: definition.output.presentationMeta(exec.arguments, value) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
  }
}
