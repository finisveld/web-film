export * from './studio-component.js'

/** Browser-first Studio protocol. Time is always in milliseconds, with exclusive ends. */
export interface StudioCue {
  id: string
  label: string
  ms: number
}
export interface StudioScene extends StudioCue {
  hold: number
  travel: number
  source?: string
  editable?: boolean
  parameters?: Record<string, { value: number; min: number; max: number; step?: number; keys?: Keyframe[] }>
}
export interface Keyframe {
  ms: number
  value: number
  ease?: 'linear' | 'smooth' | 'hold'
}
export interface StudioTimeline {
  duration: number
  chapters: StudioCue[]
  scenes: StudioScene[]
  tracks?: { label: string; items: { ms: number; end?: number; label: string }[] }[]
}
export type StudioEdits = Record<
  string,
  { hold: number; travel: number; parameters?: Record<string, { value: number; keys?: Keyframe[] }> }
>
export interface StudioConfig {
  name: string
  url?: string
  entry?: string
  width: number
  height: number
  fps: number
  close?: () => Promise<void>
  sources?: string[]
  audio?: { file: string; label: string }[]
  getAudio?: () => { file: string; label: string }[]
  getRevision?: () => string
  save?: (edits: StudioEdits, revision: string) => Promise<string>
  revision?: string
  render?: (from: number, to: number, signal: AbortSignal) => Promise<string>
  beforeRender?: (signal: AbortSignal) => Promise<void>
  watch?: string[]
}
export interface StudioRuntime {
  timeline(): StudioTimeline
  seek(ms: number): void | Promise<void>
  subscribe?(fn: (ms: number) => void): () => void
  edit?(edits: StudioEdits): void | Promise<void>
  dispose?(): void
}

/** Sample a numeric component property using local scene time. */
export function valueAt(keys: readonly Keyframe[], ms: number, initial: number) {
  const i = keys.findLastIndex((k) => k.ms <= ms)
  if (i < 0) return keys[0]?.value ?? initial
  const a = keys[i]!,
    b = keys[i + 1]
  if (!b || a.ease === 'hold') return a.value
  const t = (ms - a.ms) / (b.ms - a.ms)
  return a.value + (b.value - a.value) * (a.ease === 'smooth' ? t * t * (3 - 2 * t) : t)
}

export const channel = 'web-film/1'
/** Connect only from an explicitly enabled development reader to its local parent. */
export function connectStudio(runtime: StudioRuntime) {
  let port: MessagePort | undefined
  const unsubscribe = runtime.subscribe?.((ms) => port?.postMessage({ type: 'scroll', ms }))
  function onConnect(event: MessageEvent) {
    if (
      parent === window ||
      event.source !== parent ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(event.origin) ||
      event.data !== channel ||
      !event.ports[0]
    )
      return
    port?.close()
    const active = (port = event.ports[0])
    let pending = Promise.resolve()
    active.onmessage = ({ data: { id, method, value } }) => {
      pending = pending.then(async () => {
        try {
          if (method === 'seek') await runtime.seek(value)
          else if (method === 'edit' && runtime.edit) await runtime.edit(value)
          else if (method !== 'timeline') throw Error('Unsupported player command')
          active.postMessage({ id, value: method === 'seek' ? undefined : runtime.timeline() })
        } catch (e) {
          active.postMessage({ id, error: String(e) })
        }
      })
    }
    active.postMessage({ type: 'connected' })
  }
  function key(event: KeyboardEvent) {
    if (
      !port ||
      event.defaultPrevented ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement ||
      (event.target instanceof HTMLElement && event.target.isContentEditable)
    )
      return
    if (!isShortcut(event)) return
    event.preventDefault()
    port.postMessage({
      type: 'key',
      key: event.key,
      code: event.code,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    })
  }
  function dispose() {
    window.removeEventListener('message', onConnect)
    window.removeEventListener('keydown', key, true)
    window.removeEventListener('pagehide', dispose)
    unsubscribe?.()
    runtime.dispose?.()
    port?.close()
  }
  window.addEventListener('message', onConnect)
  window.addEventListener('keydown', key, true)
  window.addEventListener('pagehide', dispose)
  return dispose
}
export function isShortcut(e: KeyboardEvent) {
  if (e.altKey) return false
  return e.metaKey || e.ctrlKey
    ? ['s', 'z', 'y'].includes(e.key.toLowerCase())
    : [
        ' ',
        'j',
        'k',
        'l',
        'arrowleft',
        'arrowright',
        'arrowup',
        'arrowdown',
        'i',
        'o',
        'm',
        '=',
        '+',
        '-',
        '\\',
        '`',
        'home',
        'end',
      ].includes(e.key.toLowerCase())
}
