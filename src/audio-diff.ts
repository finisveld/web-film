export type CueRecord = {
  id: string
  bus: string
  start: number
  end: number
  key: string
  enabled: boolean
}

export type AudioSnapshot = { frames: number; masterKey: string; cues: CueRecord[] }

// Half-open intervals in 48 kHz stereo frames.
type Span = { start: number; end: number }
type Index = Map<string, { cue: CueRecord; order: number }>

const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0

function index(snapshot: AudioSnapshot): Index {
  if (
    !snapshot ||
    !Number.isSafeInteger(snapshot.frames) ||
    snapshot.frames < 0 ||
    !text(snapshot.masterKey) ||
    !Array.isArray(snapshot.cues)
  ) {
    throw new TypeError('Invalid audio snapshot')
  }
  const result: Index = new Map()
  for (const cue of snapshot.cues) {
    if (
      !cue ||
      !text(cue.id) ||
      !text(cue.bus) ||
      !text(cue.key) ||
      typeof cue.enabled !== 'boolean' ||
      !Number.isSafeInteger(cue.start) ||
      !Number.isSafeInteger(cue.end) ||
      cue.start < 0 ||
      cue.start >= cue.end ||
      cue.end > snapshot.frames
    ) {
      throw new TypeError('Invalid audio cue')
    }
    if (result.has(cue.id)) throw new Error(`Duplicate cue id: ${cue.id}`)
    result.set(cue.id, { cue, order: result.size })
  }
  return result
}

function overlaps(a: Span, b: Span) {
  return a.start < b.end && b.start < a.end
}

function changedIds(before: Index, after: Index) {
  const changed = new Set<string>()
  const seen: { old: CueRecord; current: CueRecord; order: number }[] = []
  for (const [id, { cue: current }] of after) {
    const previous = before.get(id)
    if (!previous) continue
    const { cue: old, order } = previous
    if (
      old.bus !== current.bus ||
      old.start !== current.start ||
      old.end !== current.end ||
      old.key !== current.key ||
      old.enabled !== current.enabled
    ) {
      changed.add(id)
    }
    if (!old.enabled || !current.enabled) continue

    // Insert in old order: each crossed cue forms a reversed pair.
    let i = seen.length
    while (i > 0) {
      const other = seen[i - 1]!
      if (other.order < order) break
      if (overlaps(old, other.old) || overlaps(current, other.current)) {
        changed.add(id)
        changed.add(other.old.id)
      }
      i--
    }
    seen.splice(i, 0, { old, current, order })
  }
  return [...changed].sort()
}

function merge(spans: Span[]) {
  const ranges: Span[] = []
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = ranges.at(-1)
    if (!last || span.start > last.end) ranges.push(span)
    else last.end = Math.max(last.end, span.end)
  }
  return ranges
}

export function diffAudio(before: AudioSnapshot, after: AudioSnapshot) {
  const a = index(before)
  const b = index(after)
  const added = [...b.keys()].filter((id) => !a.has(id)).sort()
  const removed = [...a.keys()].filter((id) => !b.has(id)).sort()
  const changed = changedIds(a, b)
  const masterChanged = before.masterKey !== after.masterKey
  const spans: Span[] = []
  const start = masterChanged ? 0 : Math.min(before.frames, after.frames)
  const end = Math.max(before.frames, after.frames)
  if (start < end) spans.push({ start, end })
  if (!masterChanged) {
    for (const id of [...added, ...removed, ...changed]) {
      for (const cue of [a.get(id)?.cue, b.get(id)?.cue]) {
        if (cue?.enabled) spans.push({ start: cue.start, end: cue.end })
      }
    }
  }
  return { added, removed, changed, masterChanged, ranges: merge(spans) }
}
