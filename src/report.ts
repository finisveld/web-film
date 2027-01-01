import { changes, snapshot } from './cache.js'
import { CacheStore, timingProfile } from './store.js'
import { plan, type Film, type Selection } from './plan.js'
import { resolveProfile, type Options } from './profile.js'

/** A metadata-only estimate. Render rechecks the complete bytes under a lease. */
export function analyze(
  film: Film,
  selection: Selection = {},
  options: Options = {},
  mode: { dense?: boolean; incremental?: boolean } = {}
) {
  const { profile, settings, seconds, dir, cache } = resolveProfile(film, options)
  const before = snapshot(film, dir, profile)
  const store = new CacheStore(cache)
  try {
    const current = before.identity
    const previous = store.last(current.scope)?.identity
    const baselines = store.baselines(current.scope)
    const enabled = (mode.incremental ?? film.inputs !== undefined) && !mode.dense
    const raw = plan(film, selection, seconds, mode.dense)
    const quarantine =
      enabled &&
      (store.quarantined(before.full) ??
        (raw.blocks.some((b) => store.blocked(before.key(b))) ? 'Blocked action' : undefined))
    const p = quarantine ? plan(film, selection, seconds, true) : raw
    let cachedFrames = 0,
      duplicateFrames = 0,
      newFrames = 0
    const seen = new Set<string>()
    const tasks = p.blocks.map((b) => {
      const n = b.end - b.start
      const action = before.key(b)
      let state: 'hold' | 'duplicate' | 'cached' | 'encode'
      if (b.start !== b.source) state = 'hold'
      else if (enabled && !quarantine && seen.has(action)) {
        state = 'duplicate'
        duplicateFrames += n
      } else if (enabled && !quarantine && store.has(action, n)) {
        state = 'cached'
        cachedFrames += n
      } else {
        state = 'encode'
        newFrames += n
      }
      if (b.start === b.source) seen.add(action)
      return { ...b, action, state }
    })
    const shots = (film.shots ?? [])
      .filter((s) => s.start < p.end && s.end > p.start)
      .map((s) => {
        const blocks = tasks.filter((b) => b.shots.includes(s.id))
        const count = (type: string) =>
          blocks.reduce((sum, b) => sum + (b.state === type ? b.end - b.start : 0), 0)
        const missing = count('encode')
        const reasons = changes(baselines.get(s.id), current, s.id, !!s.source)
        if (quarantine) reasons.push('quarantined')
        const changed = !!reasons.length
        if (missing && !changed) reasons.push(enabled ? 'missing block or partial range' : 'cache disabled')
        return {
          id: s.id,
          start: s.start,
          end: s.end,
          repeated: count('hold'),
          cached: count('cached'),
          duplicates: count('duplicate'),
          encode: missing,
          reasons,
          changed,
        }
      })
    return {
      ...p,
      blocks: tasks,
      shots,
      width: film.width,
      height: film.height,
      fps: film.fps,
      cachedFrames,
      duplicateFrames,
      newFrames,
      quarantine: quarantine || undefined,
      estimate: store.estimate(timingProfile(current.profile, film.backend, settings.workers), newFrames),
      lastDecoded: quarantine ? undefined : store.decoded(current.full, p.start, p.end),
      encoder: profile.settings.encoder,
      quality: profile.quality,
      revision: before.full,
      baseline: previous?.full,
      incremental: enabled,
    }
  } finally {
    store.close()
  }
}
