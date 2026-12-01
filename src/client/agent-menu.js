/**
 * Small DSH-styled agent listbox. React and ReactDOM.createPortal are injected
 * by the caller; this module does not import Harness Client packages.
 *
 * The chip/menu geometry follows the installed ModelSelect and PopupSelectView
 * markup/CSS: 28px trigger, 4px surface inset, 12px option labels, elevated
 * surface tokens, selected check, and a body portal to escape composer clipping.
 */
export const AGENT_PICKER_CSS = `
.apx-agent-picker { display:inline-flex; position:relative; min-width:0; }
.apx-agent-trigger { display:inline-flex; align-items:center; gap:6px; height:28px; max-width:220px; box-sizing:border-box; padding:0 7px 0 9px; border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; cursor:pointer; }
.apx-agent-trigger:hover:not(:disabled), .apx-agent-trigger[aria-expanded="true"] { background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.apx-agent-trigger:focus-visible { outline:2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset:2px; }
.apx-agent-trigger:disabled { color:var(--dsw-alias-label-dimmed, var(--dsw-alias-label-secondary)); opacity:.55; cursor:default; }
.apx-agent-trigger-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.apx-agent-chevron { flex:none; color:var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)); transition:transform 120ms ease; }
.apx-agent-trigger[aria-expanded="true"] .apx-agent-chevron { transform:rotate(180deg); }
.apx-agent-menu { position:fixed; z-index:1200; display:flex; flex-direction:column; box-sizing:border-box; margin:0; padding:4px; overflow-x:hidden; overflow-y:auto; overscroll-behavior:contain; border:1px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-lg, 12px); background:var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2)); color:var(--dsw-alias-label-primary); --dsw-elevation-stroke-color:var(--dsw-alias-border-l1); box-shadow:var(--dsw-elevation-prominent); --dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2); outline:none; font-size:12px; line-height:18px; }
.apx-agent-option { display:flex; align-items:center; gap:8px; flex:none; width:100%; min-height:30px; box-sizing:border-box; padding:6px 8px; border:0; border-radius:var(--dsw-radius-md, 8px); background:transparent; color:inherit; font:inherit; text-align:left; cursor:pointer; }
.apx-agent-option[data-highlighted="true"] { background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); }
.apx-agent-option:focus-visible { outline:2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset:-2px; }
.apx-agent-option-labels { display:flex; flex:1; flex-direction:column; gap:1px; min-width:0; }
.apx-agent-option-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.apx-agent-option-description { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-size:11px; line-height:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.apx-agent-option-check { display:inline-flex; align-items:center; justify-content:center; flex:none; width:16px; height:16px; color:var(--dsw-alias-label-primary); }
.apx-agent-empty { padding:6px 8px; color:var(--dsw-alias-label-secondary); }
@media (prefers-reduced-motion:reduce) { .apx-agent-chevron { transition:none; } }
@media (pointer:coarse) { .apx-agent-trigger { min-height:36px; } .apx-agent-option { min-height:44px; } }
`

/**
 * @param React - the shared page React runtime.
 * @param createPortal - ReactDOM.createPortal from the caller's module table.
 * @returns AgentPicker({ choices, value, onChange, disabled }).
 */
export function createAgentPicker(React, createPortal, useT) {
  if (typeof createPortal !== 'function') throw new TypeError('createAgentPicker requires createPortal')
  const { createElement: h, useState, useRef, useId, useEffect, useLayoutEffect, useCallback } = React

  function Chevron() {
    return h('svg', { className: 'apx-agent-chevron', width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
  }

  function Check() {
    return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M3.5 8l3 3 6-6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
  }

  return function AgentPicker({ choices = [], value, onChange, disabled = false, label }) {
    const t = useT()
    label ??= t('terminal.agent')
    const items = Array.isArray(choices) ? choices.filter(item => item && typeof item.typeId === 'string') : []
    const [open, setOpen] = useState(false)
    const [highlighted, setHighlighted] = useState(-1)
    const [position, setPosition] = useState(null)
    const triggerRef = useRef(null)
    const menuRef = useRef(null)
    const rowsRef = useRef([])
    const focusFrameRef = useRef(0)
    const id = `apx-agent-${useId().replace(/:/g, '')}`
    const selected = items.findIndex(item => item.typeId === value)
    const selectedItem = selected >= 0 ? items[selected] : undefined
    const choicesKey = items.map(item => `${item.typeId}:${item.label}:${item.description ?? ''}`).join('|')

    const close = useCallback((restoreFocus = false) => {
      setOpen(false)
      setPosition(null)
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
    }, [])

    const reveal = useCallback(index => {
      if (disabled || items.length === 0) return
      setHighlighted(Math.max(0, Math.min(items.length - 1, index)))
      setPosition(null)
      setOpen(true)
    }, [disabled, items.length])

    const choose = index => {
      const choice = items[index]
      if (disabled || choice === undefined) return
      close(true)
      onChange?.(choice.typeId)
    }

    useEffect(() => {
      if (disabled || items.length === 0) close(false)
    }, [disabled, items.length, close])

    // Keep the current/highlighted row valid if the owner updates choices while open.
    useEffect(() => {
      if (!open) return
      setHighlighted(index => (index >= 0 && index < items.length ? index : Math.max(0, selected)))
    }, [open, choicesKey, selected])

    // Measure only our trigger and our portal. Fixed placement flips above when
    // the lower edge has less room and clamps against the visual viewport.
    useLayoutEffect(() => {
      if (!open) return undefined
      const trigger = triggerRef.current
      const menu = menuRef.current
      if (!trigger || !menu) return undefined
      let queued = 0
      const viewport = window.visualViewport
      const update = () => {
        queued = 0
        if (!triggerRef.current || !menuRef.current) return
        const rect = trigger.getBoundingClientRect()
        const leftBound = viewport?.offsetLeft ?? 0
        const topBound = viewport?.offsetTop ?? 0
        const viewportWidth = viewport?.width ?? window.innerWidth
        const viewportHeight = viewport?.height ?? window.innerHeight
        const gutter = 8
        const gap = 6
        const rightBound = leftBound + viewportWidth
        const bottomBound = topBound + viewportHeight
        if (rect.bottom < topBound || rect.top > bottomBound || rect.right < leftBound || rect.left > rightBound) {
          close(false)
          return
        }
        const width = Math.min(Math.max(rect.width, 220), Math.max(0, viewportWidth - gutter * 2))
        const below = Math.max(0, bottomBound - rect.bottom - gap - gutter)
        const above = Math.max(0, rect.top - topBound - gap - gutter)
        const desired = Math.min(320, menu.scrollHeight || items.length * 32 + 8)
        const upward = below < desired && above > below
        const maxHeight = Math.max(0, Math.min(320, upward ? above : below))
        const height = Math.min(desired, maxHeight)
        const left = Math.max(leftBound + gutter, Math.min(rect.left, rightBound - gutter - width))
        const top = upward ? rect.top - gap - height : rect.bottom + gap
        const next = { left: Math.round(left), top: Math.max(topBound + gutter, Math.round(top)), width: Math.round(width), maxHeight: Math.floor(maxHeight) }
        setPosition(previous => previous && Object.keys(next).every(key => previous[key] === next[key]) ? previous : next)
      }
      const schedule = () => {
        if (!queued) queued = requestAnimationFrame(update)
      }
      update()
      const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined
      observer?.observe(trigger)
      observer?.observe(menu)
      window.addEventListener('resize', schedule)
      window.addEventListener('scroll', schedule, true)
      viewport?.addEventListener('resize', schedule)
      viewport?.addEventListener('scroll', schedule)
      return () => {
        if (queued) cancelAnimationFrame(queued)
        observer?.disconnect()
        window.removeEventListener('resize', schedule)
        window.removeEventListener('scroll', schedule, true)
        viewport?.removeEventListener('resize', schedule)
        viewport?.removeEventListener('scroll', schedule)
      }
    }, [open, choicesKey, close])

    useLayoutEffect(() => {
      if (!open || position === null) return undefined
      focusFrameRef.current = requestAnimationFrame(() => menuRef.current?.focus({ preventScroll: true }))
      return () => cancelAnimationFrame(focusFrameRef.current)
    }, [open, position !== null])

    useLayoutEffect(() => {
      if (!open || highlighted < 0) return
      rowsRef.current[highlighted]?.scrollIntoView({ block: 'nearest' })
    }, [open, highlighted])

    useEffect(() => {
      if (!open) return undefined
      const outside = event => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : []
        if (path.includes(triggerRef.current) || path.includes(menuRef.current)) return
        if (triggerRef.current?.contains(event.target) || menuRef.current?.contains(event.target)) return
        close(false)
      }
      const focusOutside = event => {
        if (!triggerRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) close(false)
      }
      document.addEventListener('pointerdown', outside, true)
      document.addEventListener('focusin', focusOutside, true)
      return () => {
        document.removeEventListener('pointerdown', outside, true)
        document.removeEventListener('focusin', focusOutside, true)
      }
    }, [open, close])

    const triggerKeyDown = event => {
      if (disabled) return
      const key = event.key
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End' || key === 'Enter' || key === ' ') {
        event.preventDefault()
        event.stopPropagation()
        if (key === 'Home') reveal(0)
        else if (key === 'End') reveal(items.length - 1)
        else if (key === 'ArrowUp') reveal(selected >= 0 ? selected : items.length - 1)
        else reveal(selected >= 0 ? selected : 0)
      } else if (key === 'Escape' && open) {
        event.preventDefault(); event.stopPropagation(); close(true)
      }
    }

    const menuKeyDown = event => {
      const key = event.key
      if (key === 'Tab') {
        // Return focus to the original tab sequence before the browser performs
        // its default Tab movement; don't trap focus inside the body portal.
        close(true)
        return
      }
      if (key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); close(true); return
      }
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
        event.preventDefault(); event.stopPropagation()
        setHighlighted(index => {
          if (items.length === 0) return -1
          if (key === 'Home') return 0
          if (key === 'End') return items.length - 1
          if (key === 'ArrowDown') return (index + 1 + items.length) % items.length
          return (index - 1 + items.length) % items.length
        })
        return
      }
      if (key === 'Enter' || key === ' ') {
        event.preventDefault(); event.stopPropagation(); choose(highlighted)
      }
    }

    const menu = open && typeof document !== 'undefined' ? createPortal(
      h('div', {
        ref: menuRef,
        id,
        className: 'apx-agent-menu',
        role: 'listbox',
        tabIndex: -1,
        'aria-label': label,
        'aria-activedescendant': highlighted >= 0 ? `${id}-${highlighted}` : undefined,
        style: position === null
          ? { left: 0, top: 0, width: 220, maxHeight: 320, visibility: 'hidden' }
          : position,
        onKeyDown: menuKeyDown,
      }, items.length === 0
        ? h('div', { className: 'apx-agent-empty' }, t('picker.empty'))
        : items.map((choice, index) => h('button', {
            key: choice.typeId,
            id: `${id}-${index}`,
            ref: node => { rowsRef.current[index] = node },
            className: 'apx-agent-option',
            type: 'button',
            role: 'option',
            tabIndex: -1,
            'aria-selected': choice.typeId === value,
            'data-highlighted': index === highlighted ? 'true' : 'false',
            onPointerMove: () => { if (highlighted !== index) setHighlighted(index) },
            onMouseDown: event => event.preventDefault(),
            onClick: () => choose(index),
          },
            h('span', { className: 'apx-agent-option-labels' },
              h('span', { className: 'apx-agent-option-label' }, choice.label ?? choice.typeId),
              choice.description ? h('span', { className: 'apx-agent-option-description' }, choice.description) : null,
            ),
            h('span', { className: 'apx-agent-option-check', 'aria-hidden': true }, choice.typeId === value ? h(Check) : null),
          ))),
      document.body,
    ) : null

    return h(React.Fragment, null,
      h('style', null, AGENT_PICKER_CSS),
      h('span', { className: 'apx-agent-picker' },
        h('button', {
          type: 'button',
          ref: triggerRef,
          className: 'apx-agent-trigger',
          disabled: disabled || items.length === 0,
          'aria-label': label,
          'aria-haspopup': 'listbox',
          'aria-expanded': open,
          'aria-controls': open ? id : undefined,
          onKeyDown: triggerKeyDown,
          onClick: () => open ? close(true) : reveal(selected >= 0 ? selected : 0),
        }, h('span', { className: 'apx-agent-trigger-label' }, selectedItem?.label ?? t('picker.choose')), h(Chevron)),
      ),
      menu,
    )
  }
}

export default createAgentPicker
