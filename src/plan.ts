import { time, type Source } from './runtime.js'
export interface Span {
  start: number
  end: number
}

export interface Shot extends Span {
  /** An isolated scene uses local samples and explicit dependencies. */
  source?: Source
  id: string
  revision?: string
  inputs?: string[]
}

export interface Film {
  /** Browser pages are the compatibility default. Canvas entry exports createSurface. */
  backend?: 'browser' | 'canvas'
  /** Logical project identity for relocatable, fully declared inputs. */
  namespace?: string
  /** Optional fail-closed production gate for reader previews. */
  previewOnly?: boolean
  /** Project-specific defaults shared by status, proof, render and master. */
  encoding?: { qp?: number; workers?: number }
  /** A finishing recipe resolved from the same edition. */
  finish?: import('./finish.js').FinishSpec
  /** Labels for Studio, which do not affect the picture. */
  editions?: string[]
  /** The build graph is checked again before any object is indexed. */
  compiled?: Record<string, string>
  /** Files that must stay frozen during this build without affecting cross-build reuse. */
  guards?: string[]
  player?: string
  reader?: import('./story.js').MeasuredReader
  /** Explicit splice. Normal jobs sample the named suffix from the reference reader. */
  tail?: { start: number; from: number; reference: Film }
  entry: string
  query?: string
  adapter?: string
  data?: unknown
  width: number
  height: number
  viewport?: { width: number; height: number; scale?: 'zoom' | 'transform' }
  fps: number
  frameCount: number
  shots?: Shot[]
  holds?: Span[]
  /** Declare all shared external resources. Use [] for a self-contained page. */
  inputs?: string[]
  revision?: string
  name?: string
}

export interface Selection {
  shot?: string
  /** Absolute frames. With a shot, offsets from its first frame. */
  from?: number
  to?: number
  handles?: number
}

export interface Block extends Span {
  source: number
  /** The first complete block of the same hold, even for a clipped request. */
  origin?: number
  /** Bounds on the shot clock. A corrected hold has its own validation scope. */
  hold?: [number, number]
  shots: string[]
}

export interface Plan extends Span {
  blocks: Block[]
  blockFrames: number
  outputFrames: number
  uniqueFrames: number
  repeatedFrames: number
}

export function integer(n: number, label: string, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new RangeError(`Invalid ${label}. Expected an integer from ${min} to ${max}`)
  return n
}

/** Lower bound on the sample clock. Check the timestamp directly at rounding ties. */
export function frameAt(ms: number, fps: number) {
  integer(fps, 'fps', 1, 240)
  if (!Number.isFinite(ms) || ms < 0 || ms > 1e12) throw new RangeError('Invalid time in milliseconds')
  const f = Math.floor((ms * fps) / 1000)
  if (f > 0 && ((f - 1) * 1000) / fps >= ms) return f - 1
  return (f * 1000) / fps >= ms ? f : f + 1
}

export function validate(film: Film) {
  integer(film.fps, 'fps', 1, 240)
  integer(film.frameCount, 'frameCount', 1, 100_000_000)
  for (const dim of [film.width, film.height]) {
    integer(dim, 'dimension', 2, 16384)
    if (dim % 2) throw new RangeError('H.264 dimensions must be even')
  }
  if (film.viewport) {
    const { width, height, scale } = film.viewport
    integer(width, 'viewport width')
    integer(height, 'viewport height')
    if (width * film.height !== height * film.width) throw Error('Viewport aspect ratio mismatch')
    if (scale && !['zoom', 'transform'].includes(scale)) throw Error('Unknown viewport scale')
  }
  if (!film.entry || typeof film.entry !== 'string') throw Error('Expected a local entry')
  if (film.backend && !['canvas', 'browser'].includes(film.backend)) throw Error('Unknown film backend')
  if (film.namespace !== undefined && (!film.namespace.trim() || film.namespace.length > 128))
    throw Error('Invalid project namespace')
  if (film.reader && (!film.namespace || film.player || film.backend === 'canvas'))
    throw Error('Measured readers require a browser namespace')
  if (film.tail) {
    const { start, from, reference } = film.tail
    integer(start, 'splice point', 0, film.frameCount - 1)
    integer(from, 'reference frame', 0, reference.frameCount - 1)
    if (
      reference.tail ||
      reference.backend === 'canvas' ||
      film.backend === 'canvas' ||
      reference.player ||
      film.player ||
      reference.fps !== film.fps ||
      reference.width !== film.width ||
      reference.height !== film.height ||
      reference.frameCount - from !== film.frameCount - start ||
      (reference.previewOnly && !film.previewOnly) ||
      !reference.inputs ||
      !film.inputs
    )
      throw Error('Incompatible reader splice')
    validate(reference)
    const shape = (f: Film, at: number) => {
      if (!f.shots?.some((s) => s.start === at)) throw Error('Splice must begin at a shot boundary')
      return JSON.stringify([
        f.shots.filter((s) => s.start >= at).map((s) => [s.id, s.start - at, s.end - at]),
        (f.holds ?? []).filter((s) => s.end > at).map((s) => [Math.max(0, s.start - at), s.end - at]),
      ])
    }
    if (shape(film, start) !== shape(reference, from))
      throw Error('Reader splice changed shot timing or holds')
  }
  if (film.shots?.some((s) => s.source) || film.backend === 'canvas') {
    let end = 0
    for (const shot of film.shots ?? []) {
      const r = shot.source
      if (
        shot.start !== end ||
        !r?.entry ||
        !r.id ||
        time(r.duration).ticks <= 0 ||
        time(r.offset).ticks < 0 ||
        time(r.rate).ticks <= 0
      )
        throw Error('Isolated clips need a continuous timeline and valid source times')
      end = shot.end
    }
    if (end !== film.frameCount) throw Error('The scene timeline must cover the whole film')
  }
  for (const spans of [film.shots ?? [], film.holds ?? []]) {
    if (!Array.isArray(spans)) throw Error('Expected an array of ranges')
    let end = 0
    for (const span of spans) {
      integer(span.start, 'range start', 0, film.frameCount - 1)
      integer(span.end, 'range end', span.start + 1, film.frameCount)
      if (span.start < end) throw Error('Ranges must be sorted and non-overlapping')
      end = span.end
    }
  }
  const ids = new Set<string>()
  for (const shot of film.shots ?? []) {
    if (typeof shot.id !== 'string' || !shot.id.trim() || ids.has(shot.id))
      throw Error('Shot IDs must be unique, non-empty strings')
    ids.add(shot.id)
  }
  for (const item of [film, ...(film.shots ?? [])]) {
    if (
      item.inputs !== undefined &&
      (!Array.isArray(item.inputs) || item.inputs.some((path) => typeof path !== 'string' || !path))
    )
      throw Error('Inputs must be a list of file paths')
  }
}

export function select(film: Film, selection: Selection = {}): Span {
  const { shot, handles = 0 } = selection
  const scope =
    shot === undefined ? { start: 0, end: film.frameCount } : film.shots?.find((s) => s.id === shot)
  if (!scope) throw Error(`Unknown shot "${shot}"`)
  const length = scope.end - scope.start
  const from = integer(selection.from ?? 0, 'from', 0, length - 1)
  const to = integer(selection.to ?? length, 'to', from + 1, length)
  integer(handles, 'handles', 0, film.frameCount)
  return {
    start: Math.max(0, scope.start + from - handles),
    end: Math.min(film.frameCount, scope.start + to + handles),
  }
}

export function plan(film: Film, selection: Selection = {}, segmentSeconds = 2, dense = false): Plan {
  validate(film)
  const { start, end } = select(film, selection)
  const blockFrames = integer(segmentSeconds, 'segment seconds', 1, 60) * film.fps
  const blocks: Block[] = []
  const holds = dense ? [] : (film.holds ?? [])
  const shots = film.shots ?? []
  // A named shot always has the same grid in the master and in a proof.
  // Selecting a subrange clips only the outer blocks. Interior IDRs remain reusable.
  let holdIndex = 0,
    uniqueFrames = 0
  function range(left: number, right: number, id?: string) {
    if (right <= start || left >= end) return
    const first = new Map<number, number>()
    const base = left + Math.floor((Math.max(start, left) - left) / blockFrames) * blockFrames
    for (let slot = base; slot < Math.min(right, end); slot += blockFrames) {
      const f = Math.max(start, slot)
      const stop = Math.min(slot + blockFrames, end, right)
      while (holds[holdIndex] && holds[holdIndex]!.end <= f) holdIndex++
      const hold = holds[holdIndex]
      let source = f,
        origin: number | undefined,
        bounds: [number, number] | undefined
      if ((id || !shots.length) && hold && hold.start <= f && stop <= hold.end && stop - f === blockFrames) {
        bounds = [Math.max(left, hold.start) - left, Math.min(right, hold.end) - left]
        const canonical = left + Math.max(0, Math.ceil((hold.start - left) / blockFrames)) * blockFrames
        if (canonical !== f) origin = canonical
        source = first.get(holdIndex) ?? f
        first.set(holdIndex, source)
      }
      blocks.push({
        start: f,
        end: stop,
        source,
        ...(origin === undefined ? {} : { origin }),
        ...(bounds ? { hold: bounds } : {}),
        shots: id ? [id] : [],
      })
      if (source === f) uniqueFrames += stop - f
    }
  }
  let cursor = 0
  for (const shot of shots) {
    if (cursor < shot.start) range(cursor, shot.start)
    range(shot.start, shot.end, shot.id)
    cursor = shot.end
  }
  if (cursor < film.frameCount) range(cursor, film.frameCount)
  return {
    start,
    end,
    blockFrames,
    blocks,
    outputFrames: end - start,
    uniqueFrames,
    repeatedFrames: end - start - uniqueFrames,
  }
}
