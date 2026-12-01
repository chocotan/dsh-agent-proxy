/**
 * Goal state is observed by pi-activity.js only after session/new/load has
 * supplied an exact native session id. Project-wide goal ledgers are shared
 * across pi/pie sessions and must never be attributed by cwd or recency.
 * Retained compatibility entry point for existing Bridge lifecycle callers.
 */
export function startGoalMirror() { return () => {} }
