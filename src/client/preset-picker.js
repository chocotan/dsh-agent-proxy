/**
 * New-session mode picker without the proxy-* preset cards leaked by early
 * versions of this plugin. This only filters presentation: the Host retains
 * those definitions/revisions so historical sessions can still be reopened.
 *
 * Integration:
 *   const PresetPicker = createPresetPicker(React, AgentPicker, useT)
 *   ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({
 *     name: 'conversation.hero.agentPreset', locale: 'settings.agentPreset',
 *   }, props => h(PresetPicker, { ...props, remote: ctx.remote })))
 *
 * No Harness Client package imports or private registry/store access.
 */

const BUILTIN_COPY = {
  standard: { name: '标准模式', nameKey: 'presetStandardName', descriptionKey: 'presetStandardDescription' },
  ptc: { name: 'PTC 模式', nameKey: 'presetPtcName', descriptionKey: 'presetPtcDescription' },
  minimal: { name: '极简模式', nameKey: 'presetMinimalName', descriptionKey: 'presetMinimalDescription' },
  cordis: { name: '创造模式', nameKey: 'presetCordisName', descriptionKey: 'presetCordisDescription' },
}

/** Kept pure/exported so the legacy-entry filter can be verified independently. */
export function isLegacyProxyPreset(id) {
  return typeof id === 'string' && id.startsWith('proxy-')
}

/** Map the official roster to the existing AgentPicker's option currency. */
export function presetChoices(roster, translate) {
  const entries = Array.isArray(roster?.presets) ? roster.presets : []
  return entries
    .filter(entry => entry && typeof entry.id === 'string' && !isLegacyProxyPreset(entry.id) && !entry.broken)
    .map(entry => {
      const builtin = BUILTIN_COPY[entry.id]
      let name = entry.name
      let description = entry.description
      if (builtin && (!name || name === entry.id)) {
        const translated = typeof translate === 'function' ? translate(builtin.nameKey) : undefined
        name = translated && translated !== builtin.nameKey ? translated : builtin.name
      }
      if (builtin && !description && typeof translate === 'function') {
        const translated = translate(builtin.descriptionKey)
        if (translated && translated !== builtin.descriptionKey) description = translated
      }
      return {
        typeId: entry.id,
        label: typeof name === 'string' && name.trim() ? name : entry.id,
        ...(typeof description === 'string' && description.trim() ? { description } : {}),
      }
    })
}

/**
 * Return the component registered in conversation.hero.agentPreset.
 *
 * `remote` is the public Client Remote face supplied by the integration wrapper.
 * `t` comes from the original settings.agentPreset locale namespace. Session
 * identity/blankness and recorded mode come from the slot's standard props.
 */
const modeSelectionLocked = snapshot => snapshot?.blank === false || snapshot?.running === true

export function createPresetPicker(React, AgentPicker, useT) {
  const { createElement: h, useState, useEffect, useRef, useCallback } = React

  return function PresetPicker({ remote, sessionId, useProjection, useSession, t }) {
    // useProjection is a bound Hook, not a projection store. The official
    // goal/permissions UI uses the same one-key invocation.
    const ui = useT()
    const projected = useProjection('agentPreset')
    // Draft edits do not change whether the session's mode is selectable.
    const locked = useSession(modeSelectionLocked)
    const [roster, setRoster] = useState(null)
    const [loading, setLoading] = useState(true)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    const [pending, setPending] = useState(null)
    const [committed, setCommitted] = useState(null)
    const life = useRef({ alive: false, request: 0 })

    useEffect(() => {
      life.current.alive = true
      return () => { life.current.alive = false; life.current.request += 1 }
    }, [])

    const load = useCallback(async () => {
      const request = ++life.current.request
      const current = () => life.current.alive && request === life.current.request
      setLoading(true)
      setError(null)
      try {
        if (typeof remote?.agentPresets?.list !== 'function') throw new Error(ui('preset.unavailable'))
        const result = await remote.agentPresets.list()
        if (!current()) return
        if (!result?.ok) throw new Error(result?.error?.message ?? ui('preset.loadFailed'))
        setRoster(result.value)
      } catch (failure) {
        if (current()) setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (current()) setLoading(false)
      }
    }, [remote])

    useEffect(() => { void load() }, [load])
    useEffect(() => {
      setPending(null)
      setCommitted(null)
      setError(null)
    }, [sessionId])
    useEffect(() => {
      if (committed !== null && projected === committed) setCommitted(null)
    }, [projected, committed])

    const choices = presetChoices(roster, t)
    const available = new Set(choices.map(choice => choice.typeId))
    const selected = pending ?? committed ?? (typeof projected === 'string' ? projected : undefined)
    const defaultId = roster?.presets?.find(entry => entry?.isDefault)?.id
    // A hidden historical mode is never shown as a selectable option. Existing
    // mode is not silently changed: select only runs after an explicit choice.
    const displayValue = available.has(selected) ? selected
      : available.has(defaultId) ? defaultId
      : available.has('standard') ? 'standard'
      : choices[0]?.typeId

    const choose = async id => {
      if (busy || loading || locked || !sessionId || !available.has(id)) return
      setBusy(true)
      setPending(id)
      setError(null)
      try {
        const result = await remote.agentPresets.select(sessionId, id)
        if (!life.current.alive) return
        if (!result?.ok) throw new Error(result?.error?.message ?? ui('preset.selectFailed'))
        const accepted = typeof result.value === 'string' ? result.value : id
        setCommitted(accepted)
      } catch (failure) {
        if (life.current.alive) setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (life.current.alive) {
          setBusy(false)
          setPending(null)
        }
      }
    }

    return h('div', {
      className: 'apx-preset-picker', role: 'group', 'aria-label': ui('preset.label'),
      style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 },
    },
      h(AgentPicker, {
        label: ui('preset.label'), choices, value: displayValue, onChange: choose,
        disabled: loading || busy || locked || !sessionId || choices.length === 0,
      }),
      (loading || busy) && h('span', {
        role: 'status', 'aria-live': 'polite',
        style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      }, busy ? ui('state.switching') : ui('state.loading')),
      error !== null && h('span', {
        role: 'alert', title: error,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: 260, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      },
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, error),
        h('button', {
          type: 'button', onClick: () => { void load() }, disabled: busy || loading,
          style: { color: 'inherit', font: 'inherit', background: 'transparent', border: 0, padding: 2, cursor: 'pointer', whiteSpace: 'nowrap' },
        }, ui('action.retry')),
      ),
    )
  }
}

export default createPresetPicker
