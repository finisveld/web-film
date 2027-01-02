import {
  valueAt,
  type StudioEdits,
  type StudioRuntime,
  type StudioScene,
  type StudioTimeline,
} from './studio-runtime.js'

export type ComponentScene = Omit<StudioScene, 'ms' | 'travel'> & {
  travel?: number
  /** Start a chapter at this component. It follows the scene when retimed. */
  chapter?: string
}
export interface ComponentSample {
  /** Absolute time, local time and all durations are milliseconds. */
  time: number
  localTime: number
  duration: number
  hold: number
  travel: number
  progress: number
  parameters: Record<string, number>
  signal: AbortSignal
}
export interface ComponentInstance {
  seek(sample: ComponentSample): void | Promise<void>
  dispose?(): void | Promise<void>
}
export interface StudioComponent extends ComponentScene {
  mount(context: { id: string; signal: AbortSignal }): ComponentInstance | Promise<ComponentInstance>
}

function fields(value: object, names?: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object')
  if (names && Object.keys(value).some((k) => !names.includes(k))) throw Error('Unknown edit field')
}

/** Pure validation and ripple timing for both the browser and project save handlers. */
export function componentTimeline(input: readonly ComponentScene[], edits: StudioEdits = {}): StudioTimeline {
  const ids = new Set(input.map((c) => c.id))
  if (!input.length || ids.size !== input.length) throw Error('Expected unique component scenes')
  fields(edits, [...ids])
  let duration = 0
  const chapters: StudioTimeline['chapters'] = []
  const scenes = input.map((c) => {
    const { id, label, source, editable = true, chapter } = c
    if (!id.trim() || !label.trim()) throw Error('Expected a component ID and label')
    const patch = Object.hasOwn(edits, id) ? edits[id] : undefined
    if (patch !== undefined) {
      if (!editable) throw Error('Read-only component: ' + id)
      fields(patch, ['hold', 'travel', 'parameters'])
      if (!Object.hasOwn(patch, 'hold') || !Object.hasOwn(patch, 'travel'))
        throw Error('Missing scene timing')
      if (patch.parameters !== undefined) fields(patch.parameters, Object.keys(c.parameters ?? {}))
    }
    const hold = patch ? patch.hold : c.hold
    const travel = patch ? patch.travel : (c.travel ?? 0)
    const ms = duration
    duration += hold + travel
    if (
      !Number.isFinite(hold) ||
      !Number.isFinite(travel) ||
      hold < 0 ||
      travel < 0 ||
      duration <= ms ||
      duration > Number.MAX_SAFE_INTEGER
    )
      throw Error('Invalid component timing: ' + id)
    if (chapter) chapters.push({ id, label: chapter, ms })
    const parameters = Object.fromEntries(
      Object.entries(c.parameters ?? {}).map(([name, spec]) => {
        const { min, max, step } = spec
        if (
          !name.trim() ||
          !Number.isFinite(min) ||
          !Number.isFinite(max) ||
          min > max ||
          (step !== undefined && (!Number.isFinite(step) || step <= 0))
        )
          throw Error('Invalid parameter: ' + name)
        const change =
          patch?.parameters && Object.hasOwn(patch.parameters, name) ? patch.parameters[name] : undefined
        if (change !== undefined) fields(change, ['value', 'keys'])
        const value = change ? change.value : spec.value
        const keys = change?.keys !== undefined ? change.keys : (spec.keys ?? [])
        const inRange = (n: number) => Number.isFinite(n) && n >= min && n <= max
        if (!inRange(value) || !Array.isArray(keys)) throw Error('Invalid parameter value: ' + name)
        let last = -1
        for (const key of keys) {
          fields(key, ['ms', 'value', 'ease'])
          if (
            !Number.isFinite(key.ms) ||
            key.ms < 0 ||
            key.ms <= last ||
            key.ms > hold + travel ||
            !inRange(key.value) ||
            (key.ease !== undefined && !['linear', 'smooth', 'hold'].includes(key.ease))
          )
            throw Error('Invalid local keyframe: ' + name)
          last = key.ms
        }
        return [name, { ...spec, value, keys: structuredClone(keys) }]
      })
    )
    return {
      id,
      label,
      source,
      editable,
      ms,
      hold,
      travel,
      parameters: Object.keys(parameters).length ? parameters : undefined,
    }
  })
  return { duration, chapters, scenes }
}

/** A mounted instance owns its DOM, GPU or framework resources until the next cut.
 * Edits replace the draft relative to the loaded document. Seek after editing. */
export function createComponentStudio(components: readonly StudioComponent[], initial?: StudioEdits) {
  const mounts = new Map(components.map((c) => [c.id, c]))
  let view = componentTimeline(components, initial)
  const baseline = view.scenes.map((s, i) => ({ ...s, chapter: components[i]!.chapter }))
  let active: { id: string; controller: AbortController; instance?: ComponentInstance } | undefined
  let pending = Promise.resolve()
  let closing: Promise<void> | undefined

  async function clear() {
    const previous = active
    active = undefined
    previous?.controller.abort()
    await previous?.instance?.dispose?.()
  }
  function schedule(run: () => Promise<void>) {
    const job = pending.then(() => {
      if (closing) throw Error('Component Studio is closed')
      return run()
    })
    pending = job.catch(() => {})
    return job
  }
  return {
    timeline: () => structuredClone(view),
    edit(edits: StudioEdits) {
      return schedule(async () => {
        view = componentTimeline(baseline, edits)
      })
    },
    seek(time: number) {
      return schedule(async () => {
        if (!Number.isFinite(time) || time < 0 || time > view.duration)
          throw Error('Time outside the timeline')
        const scene = view.scenes.findLast((s) => s.ms <= time)!
        const { id, ms, hold, travel } = scene
        const localTime = time - ms,
          duration = hold + travel
        try {
          if (active?.id !== id) {
            await clear()
            if (closing) throw Error('Component Studio is closed')
            const controller = new AbortController()
            active = { id, controller }
            active.instance = await mounts.get(id)!.mount({ id, signal: controller.signal })
          }
          const signal = active.controller.signal
          signal.throwIfAborted()
          const parameters = Object.fromEntries(
            Object.entries(scene.parameters ?? {}).map(([name, p]) => [
              name,
              valueAt(p.keys ?? [], localTime, p.value),
            ])
          )
          await active.instance!.seek({
            time,
            localTime,
            duration,
            hold,
            travel,
            progress: localTime / duration,
            parameters,
            signal,
          })
          signal.throwIfAborted()
        } catch (error) {
          await clear()
          throw error
        }
      })
    },
    dispose() {
      if (!closing) {
        closing = pending.then(clear)
        active?.controller.abort()
      }
      return closing
    },
  } satisfies StudioRuntime
}
