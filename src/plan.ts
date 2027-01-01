export interface Span {
  start: number
  end: number
}

export interface Shot extends Span {
  id: string
  revision?: string
  inputs?: string[]
}

export interface Film {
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
  if (!film.entry || typeof film.entry !== 'string') throw Error('Expected a local HTML entry')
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
  let holdIndex = 0,
    shotIndex = 0,
    uniqueFrames = 0
  const first = new Map<number, number>()
  for (let f = start; f < end; f += blockFrames) {
    const stop = Math.min(f + blockFrames, end)
    while (holds[holdIndex] && holds[holdIndex]!.end <= f) holdIndex++
    while (shots[shotIndex] && shots[shotIndex]!.end <= f) shotIndex++
    const ids: string[] = []
    for (let i = shotIndex; shots[i] && shots[i]!.start < stop; i++) ids.push(shots[i]!.id)
    let source = f
    const hold = holds[holdIndex]
    const shot = shots[shotIndex]
    const contained = !shots.length || (shot && shot.start <= f && shot.end >= stop)
    if (contained && hold && hold.start <= f && stop <= hold.end && stop - f === blockFrames) {
      const previous = first.get(holdIndex)
      if (previous !== undefined && (!shot || previous >= shot.start)) source = previous
      else first.set(holdIndex, f)
    }
    blocks.push({ start: f, end: stop, source, shots: ids })
    if (source === f) uniqueFrames += stop - f
  }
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
