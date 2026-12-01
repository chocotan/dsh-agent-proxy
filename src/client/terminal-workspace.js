import { terminalAppearance } from './terminal-theme.js'
import { useTerminalI18n, terminalChoices, terminalTypeLabel, ptyTypeId } from './locales.js'
import { installTerminalClipboard } from './terminal-clipboard.js'
import { installTerminalInputGuards } from './terminal-input.js'
import { installTerminalWheel } from './terminal-wheel.js'
import { terminalError, terminalErrorRecord, terminalErrorText } from '../terminal-errors.js'
/**
 * Terminal workspace client half.
 *
 * Turns a PTY session into a terminal-only main area:
 *
 * - `conversation.hero.frame` is a root-scoped HOC around the Conversation
 *   scroll body (Views + composer). Its occupant receives the original
 *   `children` and may omit them; for a session whose model selection is one of
 *   this plugin's PTY types we render the terminal instead, and for every other
 *   session we return `children` unchanged — so the chat/composer fallback is
 *   preserved without shadowing any single slot.
 * - `conversation.hero.options` holds the 对话/终端 switch, the agent choice,
 *   and the 创建终端 button.
 *
 * The screen itself reuses the public client data plane `ctx.webTerminals`
 * (`watch` roster + `view` model) and an injected xterm build; the sidebar,
 * workspace navigation and the rest of the frame are untouched.
 *
 * The module has no imports: the caller passes React and the xterm classes, so
 * the bundle/styling decision stays with the plugin build.
 */

/** One in-flight status payload parsed from the Host endpoint. */
const ENDPOINT_PATH = '/api/agent-proxy/terminal'

/** Provider route this plugin owns; a PTY session is one of its `-tui` models. */
const PROVIDER = 'agent-proxy'

/** Terminal occurrence identity used with `ctx.webTerminals.view`. */
const OCCURRENCE_KEY = 'agent-proxy-main'

/** Snapshot used until a terminal view publishes its first state. */
const EMPTY_VIEW_STATE = Object.freeze({
  phase: 'idle',
  writable: false,
  environment: undefined,
  info: undefined,
  render: undefined,
  error: undefined,
  issue: undefined,
})

/** Built-in monospace stack appended to the theme font list. */
const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/** Styles used when the caller passes no cssText. */
const DEFAULT_CSS = `
.apx-root { display:flex; flex-direction:column; height:100%; min-height:0; padding:16px 20px; box-sizing:border-box; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
.apx-button { flex:0 0 auto; border:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35)); background:transparent; color:var(--dsw-alias-label-primary, inherit); border-radius:6px; padding:2px 8px; font:inherit; cursor:pointer; }
.apx-button:hover { background:var(--dsw-alias-bg-layer-1, rgba(127,127,127,.12)); }
.apx-button:disabled { opacity:.5; cursor:default; }
.apx-main { flex:1 1 auto; min-height:0; position:relative; background:var(--dsw-alias-bg-base); }
.apx-xterm { position:absolute; inset:0; padding:0; box-sizing:border-box; }
.apx-xterm .xterm { height:100%; }
.apx-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; height:100%; font-size:13px; color:var(--dsw-alias-label-secondary, #9aa0a6); text-align:center; padding:24px; }
.apx-error { color:var(--dsw-alias-state-error-primary, #e06c75); font-size:12px; max-width:70ch; word-break:break-word; }
.apx-hero { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
.apx-hero-seg { display:inline-flex; border:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35)); border-radius:8px; overflow:hidden; }
.apx-hero-seg .apx-button { border:0; border-radius:0; padding:3px 10px; }
.apx-hero-seg .apx-button[data-active="true"] { background:var(--dsw-alias-bg-layer-1, rgba(127,127,127,.22)); font-weight:600; }
.apx-hero-agents { display:inline-flex; gap:4px; }
.apx-hero-agents .apx-button[data-active="true"] { border-color:var(--dsw-alias-brand-primary, #61afef); font-weight:600; }
.apx-hero-error { max-width:40ch; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
`

/**
 * Build the terminal workspace client plugin.
 * @param React - the browser React module table entry.
 * @param xterm - injected xterm classes: `{ Terminal, FitAddon }`.
 * @param cssText - plugin styles; omission installs the built-in stylesheet.
 * @returns `inject` and `apply` for the client plugin descriptor.
 */
export function createTerminalWorkspace(React, { Terminal, FitAddon, AgentPicker, cssText } = {}) {
  const {
    createElement: h,
    useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  } = React

  if (typeof Terminal !== 'function') throw new TypeError('createTerminalWorkspace: Terminal is required')
  if (typeof FitAddon !== 'function') throw new TypeError('createTerminalWorkspace: FitAddon is required')

  let clientCtx
  // ---------------------------------------------------------------- stores --
  /**
   * Tiny observable snapshot store. `getSnapshot` stays identity-stable between
   * writes so `useSyncExternalStore` can skip unchanged renders.
   */
  function createSnapshotStore(initial) {
    let value = initial
    const listeners = new Set()
    return {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      set(next) {
        if (Object.is(next, value)) return
        value = next
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {}
        }
      },
    }
  }

  /**
   * Per-session terminal targets: which Host terminal backs the main view, the
   * creation status, and the last error. One plugin-wide store, keyed by
   * SessionId, so the HOC and the new-session control share it.
   */
  const targets = createSnapshotStore(new Map())

  /** Read one session's target or undefined. */
  function targetOf(sessionId) {
    if (sessionId === undefined) return undefined
    return targets.getSnapshot().get(sessionId)
  }

  /** Merge one session's target and notify subscribers. */
  function patchTarget(sessionId, patch) {
    if (sessionId === undefined) return
    const current = targets.getSnapshot()
    const previous = current.get(sessionId) ?? {}
    const next = new Map(current)
    next.set(sessionId, { ...previous, ...patch })
    targets.set(next)
  }

  // ------------------------------------------------------------- endpoint --
  /** Normalise the endpoint payload into `{terminalId, info, cwd}`. */
  function parseTerminalPayload(payload) {
    if (payload === null || typeof payload !== 'object') return null
    const info = payload.info ?? payload.terminal?.info ?? payload.terminal ?? undefined
    const terminalId = payload.terminalId ?? payload.terminal?.terminalId ?? info?.id
    if (typeof terminalId !== 'string' || terminalId === '') return null
    return {
      terminalId,
      info: info !== null && typeof info === 'object' ? info : undefined,
      cwd: typeof payload.cwd === 'string'
        ? payload.cwd
        : (typeof info?.cwd === 'string' ? info.cwd : undefined),
    }
  }

  /** Read an endpoint body, treating an absent route as "not created yet". */
  async function readJson(response) {
    const text = await response.text()
    if (text === '') return undefined
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  /** `GET /api/agent-proxy/terminal?sessionId=…` — the session's live terminal, if any. */
  async function readTerminalStatus(sessionId) {
    const response = await fetch(`${ENDPOINT_PATH}?sessionId=${encodeURIComponent(String(sessionId))}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
    if (response.status === 404) return null
    if (!response.ok) {
      const payload = await readJson(response)
      throw terminalError(payload?.code ?? 'statusFailed', payload?.error ?? 'Could not read terminal status', payload?.params ?? { status: response.status })
    }
    return parseTerminalPayload(await readJson(response))
  }

  /** `POST /api/agent-proxy/terminal {sessionId, typeId}` — create the PTY terminal. */
  async function createTerminal(sessionId, typeId) {
    const response = await fetch(ENDPOINT_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: String(sessionId), typeId, locale: clientCtx?.locale.getLocale().active, colorScheme: clientCtx?.get('theme')?.getTheme()?.active?.colorScheme }),
    })
    if (!response.ok) {
      const payload = await readJson(response)
      throw terminalError(payload?.code ?? 'createFailed', payload?.error ?? 'Could not create terminal', payload?.params ?? { status: response.status })
    }
    const parsed = parseTerminalPayload(await readJson(response))
    if (parsed === null) throw terminalError('missingTerminalId', 'The terminal service returned no terminal ID')
    return parsed
  }

  /** In-flight ensure operations, so a mount and a retry never create twice. */
  const ensuring = new Map()

  /**
   * Make sure a PTY session has a Host terminal: adopt the one the endpoint
   * reports, otherwise create one. Rejections land in the target's error state.
   * @returns the resolved target.
   */
  function ensureTerminal(sessionId, typeId) {
    if (sessionId === undefined) return Promise.reject(terminalError('noSession', 'No connected session'))
    const running = ensuring.get(sessionId)
    if (running !== undefined) return running
    const job = (async () => {
      const existing = targetOf(sessionId)
      if (typeof existing?.terminalId === 'string' && existing.terminalId !== '') return existing
      patchTarget(sessionId, { status: 'loading', error: undefined, typeId })
      let found = null
      try {
        found = await readTerminalStatus(sessionId)
      } catch {
        // An absent status route is fine: creation below decides the outcome.
      }
      if (found === null) found = await createTerminal(sessionId, typeId)
      patchTarget(sessionId, {
        terminalId: found.terminalId,
        info: found.info,
        cwd: found.cwd,
        typeId,
        status: 'ready',
        error: undefined,
      })
      return targetOf(sessionId)
    })()
      .catch(error => {
        patchTarget(sessionId, {
          status: 'error',
          error: terminalErrorRecord(error),
        })
        throw error
      })
      .finally(() => { ensuring.delete(sessionId) })
    ensuring.set(sessionId, job)
    return job
  }

  // ----------------------------------------------------------------- hooks --
  /** The Session the main Conversation currently shows. */
  function useMountedSessionId(ctx) {
    const mounted = ctx.sidebarRight.mounted
    const subscribe = useMemo(() => listener => mounted.subscribe(listener), [mounted])
    const getSnapshot = useMemo(() => () => mounted.getSnapshot(), [mounted])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** The per-session model directory, or undefined when the session is unknown. */
  function useModelDirectory(ctx, sessionId) {
    const [directory, setDirectory] = useState(undefined)
    useEffect(() => {
      if (sessionId === undefined) {
        setDirectory(undefined)
        return
      }
      try {
        setDirectory(ctx.modelDirectories.directoryFor(sessionId))
      } catch {
        setDirectory(undefined)
      }
    }, [ctx, sessionId])
    return directory
  }

  /** Selected model of one directory; undefined while unavailable. */
  function useDirectorySelection(directory) {
    const subscribe = useMemo(
      () => (directory === undefined
        ? () => () => {}
        : listener => directory.store.subscribe(listener)),
      [directory],
    )
    const getSnapshot = useMemo(
      () => (directory === undefined ? () => undefined : () => directory.store.getSnapshot()?.current),
      [directory],
    )
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** PTY type id of one model selection, or undefined when it is not ours. */
  function ptyTypeOf(selection) {
    if (selection === null || typeof selection !== 'object') return undefined
    if (selection.provider !== PROVIDER) return undefined
    const model = selection.model
    if (typeof model !== 'string') return undefined
    return ptyTypeId(model) ? model : undefined
  }

  /** Subscribe to one plugin store entry for a session. */
  function useTarget(sessionId) {
    const subscribe = useMemo(() => listener => targets.subscribe(listener), [])
    const getSnapshot = useMemo(() => () => targetOf(sessionId), [sessionId])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** Theme colors and font metrics, refreshed on `theme/change` when available. */
  function useThemeSnapshot(ctx) {
    const theme = typeof ctx.get === 'function' ? ctx.get('theme') : undefined
    const subscribe = useMemo(() => (listener) => {
      const off = typeof ctx.on === 'function' ? ctx.on('theme/change', listener) : undefined
      const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : undefined
      const mediaListener = () => listener()
      media?.addEventListener?.('change', mediaListener)
      return () => {
        if (typeof off === 'function') off()
        media?.removeEventListener?.('change', mediaListener)
      }
    }, [ctx])
    const getSnapshot = useMemo(() => () => {
      try {
        return theme?.getTheme?.() ?? null
      } catch {
        return null
      }
    }, [theme])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** Resolve host theme on our own surface after CSS has committed. */
  const useXtermAppearance = (ctx, surface) => {
    const snapshot = useThemeSnapshot(ctx)
    const [appearance, setAppearance] = useState(() => terminalAppearance(snapshot))
    useLayoutEffect(() => {
      const update = () => {
        const css = surface ? getComputedStyle(surface) : undefined
        setAppearance(terminalAppearance(snapshot, css ? { background: css.backgroundColor, foreground: css.color } : undefined))
      }
      update()
      const frame = requestAnimationFrame(update)
      return () => cancelAnimationFrame(frame)
    }, [snapshot, surface])
    return appearance
  }

  // ------------------------------------------------------------ components --
  /** Fit xterm to its box, clamped by the Host's environment limits. */
  function fitScreen(xterm, fit, state, view) {
    const dimensions = fit.proposeDimensions()
    const environment = state.environment
    if (dimensions === undefined || environment === undefined) return
    const cols = Math.min(dimensions.cols, environment.maxCols)
    const rows = Math.min(dimensions.rows, environment.maxRows)
    if (cols < 2 || rows < 1) return
    xterm.resize(cols, rows)
    view.resize(cols, rows)
  }

  /** The xterm screen bound to one `TerminalView`. */
  function TerminalScreen({ ctx, sessionId, terminalId, view, appearance, label }) {
    const nodeRef = useRef(null)
    const xtermRef = useRef(undefined)
    const fitRef = useRef(undefined)
    const inputGuardsRef = useRef(undefined)
    const revisionRef = useRef(0)
    const liveRef = useRef({ state: view.state.getSnapshot(), appearance })

    // Subscribe to the view state; identity changes per published frame.
    const subscribe = useMemo(() => listener => view.state.subscribe(listener), [view])
    const getSnapshot = useMemo(() => () => view.state.getSnapshot(), [view])
    const rawState = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    const state = rawState ?? EMPTY_VIEW_STATE
    liveRef.current = { state, appearance }

    // Create the emulator once per view and attach its DOM lifetime.
    useLayoutEffect(() => {
      const node = nodeRef.current
      if (node === null) return undefined
      const initial = liveRef.current
      const xterm = new Terminal({
        minimumContrastRatio: 4.5,
        cursorBlink: true,
        fontSize: initial.appearance.fontSize,
        fontFamily: initial.appearance.fontFamily,
        scrollback: initial.state.environment?.scrollback ?? 10000,
        theme: initial.appearance.palette,
      })
      const fit = new FitAddon()
      xterm.loadAddon(fit)
      xterm.open(node)
      const disposeWheel = installTerminalWheel(xterm)
      xterm.textarea?.setAttribute('aria-label', label)
      xtermRef.current = xterm
      fitRef.current = fit
      revisionRef.current = 0
      let titleTimer
      let titleRequest
      let previousTitle
      const title = xterm.onTitleChange(rawTitle => {
        clearTimeout(titleTimer)
        if (!rawTitle?.trim() || rawTitle === previousTitle) return
        previousTitle = rawTitle
        titleTimer = setTimeout(() => {
          titleRequest?.abort()
          titleRequest = new AbortController()
          void fetch(ENDPOINT_PATH, {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, signal: titleRequest.signal,
            body: JSON.stringify({ action: 'title', sessionId, terminalId, title: rawTitle }),
          }).catch(() => {})
        }, 350)
      })

      const inputGuards = installTerminalInputGuards({ node, xterm })
      inputGuardsRef.current = inputGuards
      const disposeClipboard = installTerminalClipboard({ ctx, node, xterm, guards: inputGuards,
        writable: () => !!liveRef.current.state.writable, markTyped: inputGuards.markTyped, label })
      const input = xterm.onData(data => { view.write(data, inputGuards.isTypedInput(data)) })

      const measure = () => {
        const current = liveRef.current
        if (!current.state.writable || node.clientWidth === 0 || node.clientHeight === 0) return
        fitScreen(xterm, fit, current.state, view)
      }
      const observer = new ResizeObserver(measure)
      observer.observe(node)

      let detach
      try {
        detach = view.mount()
      } catch {
        detach = undefined
      }
      measure()

      return () => {
        observer.disconnect()
        clearTimeout(titleTimer)
        titleRequest?.abort()
        title.dispose()
        disposeWheel()
        disposeClipboard()
        inputGuards.dispose()
        inputGuardsRef.current = undefined
        input.dispose()
        xterm.dispose()
        xtermRef.current = undefined
        fitRef.current = undefined
        // Detaching leaves the Host process alive; only `view.close()` ends it.
        if (typeof detach === 'function') detach()
      }
    }, [view, ctx, sessionId, terminalId])

    useLayoutEffect(() => { xtermRef.current?.textarea?.setAttribute('aria-label', label) }, [label])

    // Theme/font changes reuse the live emulator.
    useLayoutEffect(() => {
      const xterm = xtermRef.current
      if (xterm === undefined) return
      xterm.options.theme = appearance.palette
      xterm.options.fontFamily = appearance.fontFamily
      xterm.options.fontSize = appearance.fontSize
    }, [appearance])

    // Publish one render frame at a time and acknowledge after xterm parses it.
    useLayoutEffect(() => {
      const xterm = xtermRef.current
      if (xterm === undefined) return
      const render = state.render
      if (render === undefined || render.revision <= revisionRef.current) return
      revisionRef.current = render.revision
      if (render.frame.type === 'snapshot') {
        xterm.reset()
        xterm.resize(render.frame.info.cols, render.frame.info.rows)
      }
      const data = render.frame.type === 'snapshot' ? render.frame.screen : render.frame.data
      xterm.write(data, () => { view.acknowledge(render.revision) })
    }, [state.render, view])

    // Focus the screen when it becomes writable, unless the person is elsewhere.
    useLayoutEffect(() => {
      const xterm = xtermRef.current
      const node = nodeRef.current
      if (xterm === undefined || node === null || !state.writable) return
      if (inputGuardsRef.current?.shouldFocus()) xterm.focus()
    }, [state.writable, view])

    useLayoutEffect(() => {
      if (xtermRef.current && state.environment) xtermRef.current.options.scrollback = state.environment.scrollback
    }, [state.environment?.scrollback, view])

    // Input is only enabled for the writable view; size follows the writable state.
    useLayoutEffect(() => {
      const xterm = xtermRef.current
      if (xterm === undefined) return
      xterm.options.disableStdin = !state.writable
      const node = nodeRef.current
      if (state.writable && node !== null && node.clientWidth > 0 && node.clientHeight > 0) {
        fitScreen(xterm, fitRef.current, state, view)
      } else if (state.info !== undefined) {
        xterm.resize(state.info.cols, state.info.rows)
      }
    }, [state.writable, state.info?.cols, state.info?.rows, view])

    return h('div', { className: 'apx-xterm', ref: nodeRef, 'data-terminal-writable': state.writable ? 'true' : 'false' })
  }

  /** One stable snapshot selector over a `TerminalView.state` store. */
  function useTerminalViewState(view) {
    const subscribe = useMemo(() => (view === undefined ? () => () => {} : listener => view.state.subscribe(listener)), [view])
    const getSnapshot = useMemo(() => (view === undefined ? () => undefined : () => view.state.getSnapshot()), [view])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** Terminal-only main area for one PTY session. */
  function TerminalMain({ ctx, sessionId, typeId, occurrenceId }) {
    const t = useTerminalI18n(React, ctx)
    const target = useTarget(sessionId)
    const [surface, setSurface] = useState(null)
    const appearance = useXtermAppearance(ctx, surface)
    const typeLabel = terminalTypeLabel(typeId, t)

    const terminalId = typeof target?.terminalId === 'string' ? target.terminalId : undefined
    const view = useMemo(() => {
      if (terminalId === undefined) return undefined
      try {
        // Key and content identity both name the Host terminal: reconnecting to a
        // new terminal must build a new view instead of reusing the closed one.
        const occurrence = `${OCCURRENCE_KEY}:${terminalId}:${occurrenceId}`
        return ctx.webTerminals.view(sessionId, occurrence, occurrence, terminalId)
      } catch {
        return undefined
      }
    }, [ctx, sessionId, terminalId, occurrenceId])
    const viewState = useTerminalViewState(view)
    useEffect(() => {
      if (terminalId === undefined) return
      let active = true
      const collapse = () => {
        if (active && ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded()
      }
      // Sidebar terminal discovery may publish after the main view mounts.
      // Use the column's navigation owner (not layout's geometry reporting).
      queueMicrotask(collapse)
      const release = ctx.sidebarRight.openTabs.subscribe(() => queueMicrotask(collapse))
      return () => { active = false; release() }
    }, [ctx, terminalId])

    // Adopt or create the Host terminal for this session once; a failure and a
    // closed terminal wait for the toolbar button instead of retrying in a loop.
    useEffect(() => {
      if (sessionId === undefined) return
      if (terminalId !== undefined) return
      if (target?.status === 'closed' || target?.status === 'error' || target?.status === 'loading') return
      void ensureTerminal(sessionId, typeId).catch(() => {})
    }, [sessionId, typeId, terminalId, target?.status])

    // Keep the public terminal inventory current even though the sidebar body
    // is hidden. Otherwise a restored PTY is absent from a settled old cache.
    useEffect(() => ctx.webTerminals.watch(sessionId, () => {}), [ctx, sessionId])
    const refreshedMissing = useRef(new WeakSet())
    useEffect(() => {
      if (viewState?.issue !== 'missingTerminal' || !view || sessionId === undefined) return
      if (refreshedMissing.current.has(view)) return
      refreshedMissing.current.add(view)
      let active = true
      void view.refresh().then(() => {
        if (!active || view.state.getSnapshot().issue !== 'missingTerminal') return
        patchTarget(sessionId, { terminalId: undefined, status: 'idle' })
      })
      return () => { active = false }
    }, [viewState?.issue, sessionId, view])

    const reconnect = useCallback(() => {
      if (sessionId === undefined) return
      // Reconnect always asks the Host for a fresh terminal: a closed or exited
      // one cannot be revived, and the status route would only report it again.
      patchTarget(sessionId, { terminalId: undefined, info: undefined, status: 'loading', error: undefined })
      void createTerminal(sessionId, typeId)
        .then(created => {
          patchTarget(sessionId, {
            terminalId: created.terminalId,
            info: created.info,
            cwd: created.cwd,
            typeId,
            status: 'ready',
            error: undefined,
          })
        })
        .catch(failure => {
          patchTarget(sessionId, {
            status: 'error',
            error: terminalErrorRecord(failure),
          })
        })
    }, [sessionId, typeId])

    const cwd = target?.cwd ?? target?.info?.cwd ?? viewState?.environment?.cwd ?? viewState?.info?.cwd
    const phase = target?.status ?? (terminalId === undefined ? 'loading' : 'ready')
    const error = target?.error === undefined
      ? viewState?.error ?? (viewState?.issue === 'missingTerminal' ? t('terminal.ended') : undefined)
      : terminalErrorText(target.error, t)
    const showTerminal = view !== undefined && terminalId !== undefined && phase !== 'closed' && viewState?.issue !== 'missingTerminal'

    return h('section', { className: 'apx-root', ref: setSurface, 'data-color-scheme': appearance.scheme, 'data-agent-proxy-terminal': '', 'data-session-id': sessionId, 'data-terminal-id': terminalId },
      h('div', { className: 'apx-main' },
        showTerminal
          ? h(TerminalScreen, {
              ctx, sessionId, terminalId, view,
              appearance,
              label: typeId === 'shell-tui' ? typeLabel : t('terminal.screen', { name: typeLabel }),
            })
          : h('div', { className: 'apx-empty' },
              h('div', null, phase === 'closed' ? t('terminal.closed') : phase === 'error' ? t('terminal.failed') : t('terminal.opening')),
              error !== undefined && h('div', { className: 'apx-error' }, error),
              (phase === 'error' || phase === 'closed' || error !== undefined) && h('button', { type: 'button', className: 'apx-button', onClick: reconnect }, t('action.retry')),
            ),
      ),
    )
  }

  /** Hidden retained conversation frames must not attach the same terminal twice. */
  function VisibleTerminal({ ctx, sessionId, typeId }) {
    const root = useRef(null)
    const occurrenceId = React.useId()
    const [visible, setVisible] = useState(false)
    useLayoutEffect(() => {
      const node = root.current
      if (!node) return
      let intersecting = false
      const update = () => setVisible(intersecting && document.visibilityState !== 'hidden'
        && node.getClientRects().length > 0 && node.clientWidth > 0 && node.clientHeight > 0)
      const resize = new ResizeObserver(update)
      const intersection = new IntersectionObserver(entries => {
        intersecting = entries.some(entry => entry.isIntersecting)
        update()
      })
      resize.observe(node)
      intersection.observe(node)
      document.addEventListener('visibilitychange', update)
      return () => {
        resize.disconnect()
        intersection.disconnect()
        document.removeEventListener('visibilitychange', update)
      }
    }, [])
    return h('div', { ref: root, style: { height: '100%', minHeight: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column' } },
      visible ? h(TerminalMain, { ctx, sessionId, typeId, occurrenceId }) : null)
  }

  /** Root HOC around the Conversation scroll body: terminal replaces it for PTY sessions. */
  function ConversationFrame({ ctx, children }) {
    const sessionId = useMountedSessionId(ctx)
    const directory = useModelDirectory(ctx, sessionId)
    const selection = useDirectorySelection(directory)
    const typeId = ptyTypeOf(selection)
    useEffect(() => {
      const external = selection?.provider === PROVIDER ? selection.model?.split('::')[0] : undefined
      if (!sessionId || !['pi', 'pie'].includes(external)) return
      const controller = new AbortController()
      void fetch('/api/agent-proxy/acp-state', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
      }).catch(() => {})
      return () => controller.abort()
    }, [sessionId, selection?.provider, selection?.model?.split('::')[0]])
    if (sessionId === undefined || typeId === undefined) return children
    return h(VisibleTerminal, { key: sessionId, ctx, sessionId, typeId })
  }

  /** The new-session 对话/终端 control, its agent choice, and the create button. */
  function HeroModeOptions({ ctx, sessionId }) {
    const t = useTerminalI18n(React, ctx)
    const mountedSessionId = useMountedSessionId(ctx)
    const effectiveSessionId = sessionId ?? mountedSessionId
    const [mode, setMode] = useState('chat')
    const [typeId, setTypeId] = useState('pi-tui')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(undefined)

    const create = useCallback(() => {
      const targetSessionId = effectiveSessionId
      if (targetSessionId === undefined || busy) return
      setBusy(true)
      setError(undefined)
      patchTarget(targetSessionId, { status: 'loading', error: undefined, typeId })
      void (async () => {
        try {
          const created = await createTerminal(targetSessionId, typeId)
          patchTarget(targetSessionId, {
            terminalId: created.terminalId,
            info: created.info,
            cwd: created.cwd,
            typeId,
            status: 'ready',
            error: undefined,
          })
          // The Host also selects this session's model, so the frame HOC takes over.
          setMode('terminal')
        } catch (failure) {
          const message = terminalErrorRecord(failure)
          setError(message)
          patchTarget(targetSessionId, { status: 'error', error: message })
        } finally {
          setBusy(false)
        }
      })()
    }, [effectiveSessionId, busy, typeId])

    if (effectiveSessionId === undefined) return null

    return h('div', { className: 'apx-hero' },
      h('div', { className: 'apx-hero-seg', role: 'group', 'aria-label': t('session.type') },
        h('button', {
          type: 'button', className: 'apx-button', 'data-active': mode === 'chat' ? 'true' : 'false', 'aria-pressed': mode === 'chat',
          onClick: () => { setMode('chat') },
        }, t('session.chat')),
        h('button', {
          type: 'button', className: 'apx-button', 'data-active': mode === 'terminal' ? 'true' : 'false', 'aria-pressed': mode === 'terminal',
          onClick: () => { setMode('terminal') },
        }, t('terminal.name')),
      ),
      mode === 'terminal' && h(AgentPicker, {
        label: t('terminal.agent'), choices: terminalChoices(t), value: typeId, onChange: setTypeId, disabled: busy,
      }),
      mode === 'terminal' && h('button', {
        type: 'button', className: 'apx-button', onClick: create, disabled: busy,
      }, busy ? t('terminal.creating') : t('terminal.create')),
      mode === 'terminal' && error !== undefined && h('span', { className: 'apx-error apx-hero-error', title: terminalErrorText(error, t), role: 'alert' }, terminalErrorText(error, t)),
    )
  }

  // ---------------------------------------------------------------- plugin --
  return {
    inject: ['slots', 'sidebarRight', 'modelDirectories', 'webTerminals'],

    apply(ctx) {
      clientCtx = ctx
      // Component styles live with the plugin and are removed on unload. The
      // caller's cssText (for example the bundled xterm stylesheet) is appended
      // after the built-in layout styles so it can override them, never replace
      // the layout the screen needs.
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const style = document.createElement('style')
        style.dataset.agentProxyTerminal = ''
        style.textContent = typeof cssText === 'string' && cssText !== ''
          ? `${DEFAULT_CSS}\n${cssText}`
          : DEFAULT_CSS
        document.head.appendChild(style)
        return () => { style.remove() }
      }, 'agent-proxy-terminal.styles')

      // Hide the shipped session-title/view chrome only while the main
      // selection is a terminal. Disposing our single-slot occupant restores
      // the original header, including its own stores and child registrations.
      let headerReady = false
      let headerOff
      let directoryOff = () => {}
      const releaseHeader = () => { if (headerOff) { const off = headerOff; headerOff = undefined; off() } }
      const syncHeader = () => {
        let selection
        try {
          const id = ctx.sidebarRight.mounted.getSnapshot()
          if (id) selection = ctx.modelDirectories.directoryFor(id).store.getSnapshot().current
        } catch {}
        if (headerReady && ptyTypeOf(selection)) {
          if (!headerOff) headerOff = ctx.slots.register({ name: 'conversation.session.header', priority: -20 }, () => null)
        } else releaseHeader()
      }
      const bindHeader = () => {
        directoryOff()
        directoryOff = () => {}
        try {
          const id = ctx.sidebarRight.mounted.getSnapshot()
          if (id) directoryOff = ctx.modelDirectories.directoryFor(id).store.subscribe(syncHeader)
        } catch {}
        syncHeader()
      }
      ctx.slots.inject('conversation.session.header', () => {
        headerReady = true
        bindHeader()
        return () => { headerReady = false; releaseHeader() }
      })
      ctx.effect(() => {
        const off = ctx.sidebarRight.mounted.subscribe(bindHeader)
        const reset = ctx.on('connection/reset', bindHeader)
        bindHeader()
        return () => { off(); reset(); directoryOff(); releaseHeader() }
      }, 'agent-proxy-terminal.header')

      ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
        name: 'conversation.hero.frame',
        id: 'agent-proxy-terminal-frame',
        order: -100,
      }, props => h(ConversationFrame, { ctx, children: props.children })))

      ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
        name: 'conversation.hero.options',
        id: 'agent-proxy-terminal-mode',
        order: 20,
      }, props => h(HeroModeOptions, { ctx, sessionId: props.sessionId })))
    },
  }
}

export default createTerminalWorkspace
