// The runtime is also bundled into reader and studio pages. Keep it free of Node imports.
export { createLayerCache } from './layers.js'
export type RationalTime = { ticks: number; rate: number }
export type Time = number | RationalTime
export type Range = { start: number; end: number }
export type Scene = {
  id: string
  /** A local ES module exporting draw(sample) or an asynchronous mount(surface) factory. */
  entry: string
  duration: Time
  inputs?: string[]
  data?: unknown
  /** Stationary ranges in source seconds. */
  stills?: { start: Time; end: Time }[]
  /** Explicit dependencies for transitions and overlays. */
  dependsOn?: Scene[]
}
export type Placement = {
  scene: Scene
  id?: string
  trim?: Time
  rate?: Time
  duration?: Time
  data?: unknown
}
export type Source = {
  id: string
  entry: string
  offset: RationalTime
  rate: RationalTime
  duration: RationalTime
  data?: unknown
  dependencies?: unknown[]
}
export interface SceneSample {
  localFrame: number
  localTime: RationalTime
  time: number
  progress: number
  duration: number
  fps: number
}
export interface PlacedShot extends Range {
  id: string
  inputs: string[]
  source: Source
}
export interface Timeline {
  fps: number
  frameCount: number
  shots: PlacedShot[]
  holds: Range[]
}

function normal(n: bigint, d: bigint): RationalTime {
  if (d <= 0n) throw Error('A time rate must be positive')
  let x = n < 0n ? -n : n,
    y = d
  while (y) [x, y] = [y, x % y]
  const ticks = Number(n / x),
    rate = Number(d / x)
  if (!Number.isSafeInteger(ticks) || !Number.isSafeInteger(rate)) throw Error('Unsafe timing precision')
  return { ticks, rate }
}

/** Exact seconds. Decimal literals use their decimal representation. */
export function time(value: Time): RationalTime {
  if (
    typeof value === 'object' &&
    value &&
    Number.isSafeInteger(value.ticks) &&
    Number.isSafeInteger(value.rate)
  )
    return normal(BigInt(value.ticks), BigInt(value.rate))
  if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('Expected a finite time or rational')
  const [digits, exponent = '0'] = String(value).split('e')
  const places = (digits!.split('.')[1]?.length ?? 0) - Number(exponent)
  return normal(
    BigInt(digits!.replace('.', '')) * 10n ** BigInt(Math.max(0, -places)),
    10n ** BigInt(Math.max(0, places))
  )
}

export function seconds(t: RationalTime) {
  return t.ticks / t.rate
}
function add(a: RationalTime, b: RationalTime, sign = 1n) {
  return normal(
    BigInt(a.ticks) * BigInt(b.rate) + sign * BigInt(b.ticks) * BigInt(a.rate),
    BigInt(a.rate) * BigInt(b.rate)
  )
}
function mul(a: RationalTime, b: RationalTime) {
  return normal(BigInt(a.ticks) * BigInt(b.ticks), BigInt(a.rate) * BigInt(b.rate))
}
export function frameCeil(t: RationalTime, fps: number) {
  if (!Number.isSafeInteger(fps) || fps < 1) throw Error('Invalid frame rate')
  const n = BigInt(t.ticks) * BigInt(fps),
    d = BigInt(t.rate)
  const f = Number(n > 0n ? (n + d - 1n) / d : n / d)
  if (!Number.isSafeInteger(f)) throw Error('Frame count exceeds supported range')
  return f
}

export function defineScene<T extends Scene>(scene: T): T {
  if (!scene.id.trim() || !scene.entry.trim() || time(scene.duration).ticks <= 0)
    throw Error('A scene needs an ID, a module and a positive duration')
  return scene
}
export function clip(scene: Scene, options: Omit<Placement, 'scene'> = {}): Placement {
  return { ...options, scene: defineScene(scene) }
}

function dependenciesOf(scene: Scene): unknown[] | undefined {
  return scene.dependsOn?.map((s) => [
    s.id,
    s.entry,
    s.data !== undefined,
    structuredClone(s.data ?? null),
    time(s.duration),
    dependenciesOf(s) ?? null,
  ])
}
function dependencies(scene: Scene, seen = new Set<Scene>()): string[] {
  if (seen.has(scene)) throw Error('Circular scene dependency')
  seen.add(scene)
  const files = [
    scene.entry,
    ...(scene.inputs ?? []),
    ...(scene.dependsOn ?? []).flatMap((s) => dependencies(s, seen)),
  ]
  seen.delete(scene)
  return files
}

/** Compose source clips on one output clock. Adjacent cuts share one rounded boundary. */
export function defineTimeline(placements: Placement[], fps = 30): Timeline {
  const shots: PlacedShot[] = [],
    holds: Range[] = []
  const ids = new Set<string>()
  let cursor = time(0)
  for (const item of placements) {
    const scene = defineScene(item.scene)
    const id = item.id ?? scene.id
    if (!id.trim() || ids.has(id)) throw Error('Provide a unique placement ID for each repeated clip')
    ids.add(id)
    const trim = time(item.trim ?? 0),
      rate = time(item.rate ?? 1),
      duration = time(scene.duration)
    if (trim.ticks < 0 || rate.ticks <= 0) throw Error('Invalid source trim or playback rate')
    const inverse = { ticks: rate.rate, rate: rate.ticks }
    const span = item.duration === undefined ? mul(add(duration, trim, -1n), inverse) : time(item.duration)
    if (span.ticks <= 0 || add(add(trim, mul(span, rate)), duration, -1n).ticks > 0)
      throw Error('Clip exceeds its source')
    const next = add(cursor, span)
    const start = frameCeil(cursor, fps),
      end = frameCeil(next, fps)
    if (end <= start) throw Error('Clip contains no output sample')
    const offset = add(trim, mul(add({ ticks: start, rate: fps }, cursor, -1n), rate))
    shots.push({
      id,
      start,
      end,
      inputs: [...new Set(dependencies(scene))],
      source: {
        id: scene.id,
        entry: scene.entry,
        offset,
        rate,
        duration,
        data: item.data === undefined ? scene.data : item.data,
        dependencies: dependenciesOf(scene),
      },
    })
    const boundary = (v: RationalTime) => frameCeil(add(cursor, mul(add(v, trim, -1n), inverse)), fps)
    let previous = time(0)
    for (const hold of scene.stills ?? []) {
      const a = time(hold.start),
        b = time(hold.end)
      if (add(a, previous, -1n).ticks < 0 || add(b, a, -1n).ticks <= 0 || add(b, duration, -1n).ticks > 0)
        throw Error('Invalid still range in ' + id)
      previous = b
      const first = Math.max(start, boundary(a)),
        last = Math.min(end, boundary(b))
      if (last > first) holds.push({ start: first, end: last })
    }
    cursor = next
  }
  if (!shots.length) throw Error('Empty timeline')
  return { fps, frameCount: shots.at(-1)!.end, shots, holds }
}

/** Locate a shot on a half-open frame grid, including reverse seeks and gaps. */
export function shotAt<T extends Range>(shots: readonly T[], frame: number): T | undefined {
  let lo = 0,
    hi = shots.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (shots[mid]!.end <= frame) lo = mid + 1
    else hi = mid
  }
  const shot = shots[lo]
  return shot && shot.start <= frame ? shot : undefined
}
export function sampleAt(shot: Range & { source: Source }, frame: number, fps: number): SceneSample {
  if (!Number.isSafeInteger(frame) || frame < shot.start || frame >= shot.end) throw Error('Outside clip')
  const localFrame = frame - shot.start
  const localTime = add(shot.source.offset, mul({ ticks: localFrame, rate: fps }, shot.source.rate))
  const t = seconds(localTime),
    duration = seconds(shot.source.duration)
  return { localFrame, localTime, time: t, progress: t / duration, duration, fps }
}

export type SceneHost<T = unknown> = { canvas: T; width: number; height: number; data: unknown; fps: number }
export interface SceneInstance {
  ready?(): void | Promise<void>
  sample(at: SceneSample): void | Promise<void>
  dispose?(): void | Promise<void>
}
export type SceneModule<T = unknown> = {
  mount?(host: SceneHost<T>): SceneInstance | Promise<SceneInstance>
  draw?(sample: SceneHost<T> & SceneSample): void | Promise<void>
}
/** Shared lifecycle for an interactive reader, a capture worker and a native surface. */
export function createPlayer<T>(
  timeline: Pick<Timeline, 'fps' | 'frameCount' | 'shots'>,
  surface: Omit<SceneHost<T>, 'data' | 'fps'>,
  load: (shot: PlacedShot) => Promise<SceneModule<T>>
) {
  let active: PlacedShot | undefined, instance: SceneInstance | undefined
  let busy = false,
    closed = false
  async function clear() {
    const before = instance
    instance = undefined
    active = undefined
    await before?.dispose?.()
  }
  return {
    async seekFrame(frame: number) {
      if (busy || closed) throw Error('Player is busy or closed')
      const shot = shotAt(timeline.shots, frame)
      if (!shot || !Number.isSafeInteger(frame)) throw Error('Frame outside timeline')
      busy = true
      try {
        if (shot !== active) {
          await clear()
          const mod = await load(shot)
          const host = { ...surface, fps: timeline.fps, data: structuredClone(shot.source.data) }
          if (mod.mount) instance = await mod.mount(host)
          else if (mod.draw) instance = { sample: (at) => mod.draw!({ ...host, ...at }) }
          else throw Error('A scene must export draw or mount')
          await instance.ready?.()
          active = shot
        }
        await instance!.sample(sampleAt(shot, frame, timeline.fps))
      } catch (error) {
        // A rejected ready or sample must never leave a half-mounted scene for the next seek.
        await clear()
        throw error
      } finally {
        busy = false
      }
    },
    async close() {
      if (busy) throw Error('Wait for the current sample')
      closed = true
      await clear()
    },
  }
}
