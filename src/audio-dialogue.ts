type MixOptions = {
  start?: number
  musicLevel?: (absoluteSample: number) => number
  voiceGain?: number
  musicGain?: number
  limiter?: { threshold: number; knee: number }
  normalizePeak?: number
}

type Take = { start: number; end: number }
type DuckOptions = {
  lead: number
  tail: number
  mergeGap: number
  attack: number
  release: number
  depth: number
}

function checkFrame(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Frame positions and durations must be nonnegative safe integers')
  }
}

function checkPositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be finite and positive`)
  }
}

function linearGain(db: number): number {
  if (!Number.isFinite(db)) throw new RangeError('Gain in dB must be finite')
  const gain = 10 ** (db / 20)
  if (!Number.isFinite(gain)) throw new RangeError('Linear gain overflow')
  return gain
}

/** Mix one 48 kHz block, or a complete program when normalizing. */
export function mixDialogue(
  music: Float32Array,
  voice: Float32Array,
  options: MixOptions = {}
): { pcm: Float32Array; peak: number; limited: number; scale: number } {
  if (!(music instanceof Float32Array) || !(voice instanceof Float32Array)) {
    throw new TypeError('Music and voice must be Float32Arrays')
  }
  if (music.length !== 2 * voice.length) {
    throw new RangeError('Stereo music and mono voice must have the same frame count')
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('Expected mixer options')
  }
  const { start = 0, musicLevel, musicGain = 0, voiceGain = 0, limiter, normalizePeak } = options
  checkFrame(start)
  if (voice.length) checkFrame(start + (voice.length - 1))
  if (musicLevel !== undefined && typeof musicLevel !== 'function') {
    throw new TypeError('musicLevel must be a function')
  }
  if (limiter !== undefined && normalizePeak !== undefined) {
    throw new RangeError('limiter and normalizePeak are mutually exclusive')
  }
  if (limiter !== undefined) {
    checkPositive(limiter.threshold, 'threshold')
    checkPositive(limiter.knee, 'knee')
  }
  if (normalizePeak !== undefined) checkPositive(normalizePeak, 'normalizePeak')

  const bedGain = linearGain(musicGain)
  const speechGain = linearGain(voiceGain)
  const pcm = new Float32Array(music.length)
  let peak = 0
  let limited = 0
  for (let i = 0; i < voice.length; i++) {
    const level = musicLevel === undefined ? 1 : musicLevel(start + i)
    if (!Number.isFinite(level)) throw new RangeError('musicLevel must return a finite number')
    const gain = bedGain * level
    const speech = voice[i]! * speechGain
    const j = 2 * i
    let left = music[j]! * gain + speech
    let right = music[j + 1]! * gain + speech
    if (limiter !== undefined) {
      const { threshold, knee } = limiter
      const amplitude = Math.max(Math.abs(left), Math.abs(right))
      if (amplitude > threshold) {
        const factor = (threshold + knee * Math.tanh((amplitude - threshold) / knee)) / amplitude
        left *= factor
        right *= factor
        limited++
      }
    }
    pcm[j] = left
    pcm[j + 1] = right
    if (!Number.isFinite(pcm[j]) || !Number.isFinite(pcm[j + 1])) {
      throw new RangeError(`Non-finite sample at frame ${start + i}`)
    }
    // Only normalization measures the stored Float32 mix rather than the double-precision sum.
    if (normalizePeak !== undefined) {
      peak = Math.max(peak, Math.abs(pcm[j]!), Math.abs(pcm[j + 1]!))
    } else {
      peak = Math.max(peak, Math.abs(left), Math.abs(right))
    }
  }

  let scale = 1
  if (normalizePeak !== undefined && peak > normalizePeak) {
    scale = Math.fround(normalizePeak / peak)
    for (let j = 0; j < pcm.length; j++) pcm[j] = pcm[j]! * scale
    // A common nonnegative scale preserves the ordering of absolute sample values.
    peak = Math.fround(peak * scale)
  }
  return { pcm, peak, limited, scale }
}

/** Build a seekable envelope with attack before and release after each expanded take. */
export function dialogueDuck(takes: Take[], options: DuckOptions): (frame: number) => number {
  if (!Array.isArray(takes)) throw new TypeError('Expected an array of takes')
  const { lead, tail, mergeGap, attack, release, depth } = options
  for (const duration of [lead, tail, mergeGap, attack, release]) checkFrame(duration)
  if (!Number.isFinite(depth) || depth < 0 || depth > 1) {
    throw new RangeError('depth must be between 0 and 1')
  }

  const expanded = takes
    .map(({ start, end }) => {
      checkFrame(start)
      checkFrame(end)
      if (end <= start) throw new RangeError('Take end must be after start')
      checkFrame(end + tail)
      return { start: Math.max(0, start - lead), end: end + tail }
    })
    .sort((a, b) => a.start - b.start)
  const spans: Take[] = []
  for (const take of expanded) {
    const last = spans[spans.length - 1]
    if (last && take.start - last.end < mergeGap) {
      last.end = Math.max(last.end, take.end)
    } else {
      spans.push(take)
    }
  }

  // The first span starting after the frame stays the same between consecutive starts.
  let nextIndex = 0
  return (frame) => {
    checkFrame(frame)
    if (
      (nextIndex > 0 && frame < spans[nextIndex - 1]!.start) ||
      (nextIndex < spans.length && frame >= spans[nextIndex]!.start)
    ) {
      let lo = 0
      let hi = spans.length
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (spans[mid]!.start <= frame) lo = mid + 1
        else hi = mid
      }
      nextIndex = lo
    }
    const previous = spans[nextIndex - 1]
    const next = spans[nextIndex]
    if (previous && frame < previous.end) return 1 - depth
    // In a gap, use the stronger of the two neighboring ramps, even if they overlap.
    const out = previous && release > 0 ? 1 - (frame - previous.end) / release : 0
    const into = next && attack > 0 ? 1 - (next.start - frame) / attack : 0
    const t = Math.max(0, out, into)
    return 1 - depth * t * t * (3 - 2 * t)
  }
}
