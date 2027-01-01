export type Envelope = [number, number][]

export type Layer = {
  start: number
  samples: Float32Array
  gain?: number
  pan?: number
  fadeIn?: number
  fadeOut?: number
  level?: Envelope
}

const RATE = 48_000
const PCM_FRAME_BYTES = 4

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected a finite number')
  return value
}

function frames(data: Float32Array | Float64Array, start: number): number {
  const count = data.length / 2
  if (!Number.isInteger(count)) throw new RangeError('Expected complete stereo frames')
  if (!Number.isSafeInteger(start) || (count > 0 && !Number.isSafeInteger(start + (count - 1)))) {
    throw new RangeError('Frame positions must be safe integers')
  }
  return count
}

function validateSamples(data: Float32Array | Float64Array): void {
  for (let i = 0; i < data.length; i++) finite(data[i]!)
}

function amplitude(db: number): number {
  return finite(10 ** (finite(db) / 20))
}

// Calls advance monotonically. Only the segment index is incremental, never time.
function levelReader(points?: Envelope): (frame: number) => number {
  if (!points?.length) return () => 1
  let previous = -Infinity
  for (const [time, value] of points) {
    if (finite(time) <= previous) throw new RangeError('Envelope times must increase')
    finite(value)
    previous = time
  }

  let next = 0
  return (frame) => {
    const t = frame / RATE
    while (next < points.length && points[next]![0] <= t) next++
    if (next === 0) return points[0]![1]
    const a = points[next - 1]!
    const b = points[next]
    if (!b) return a[1]
    const fraction = (t - a[0]) / (b[0] - a[0])
    return a[1] + (b[1] - a[1]) * fraction
  }
}

function fadeFrames(seconds: number, length: number): number {
  if (finite(seconds) < 0) throw new RangeError('Fade duration must be nonnegative')
  return Math.min(length, Math.round(seconds * RATE))
}

function fade(position: number, length: number): number {
  if (length === 1) return 1 // A one-frame crossfade switches immediately.
  return Math.sin((position / (length - 1)) * (Math.PI / 2)) ** 2
}

export function addLayer(target: Float64Array, offset: number, layer: Layer): void {
  const { samples, start, gain = 0, pan = 0, fadeIn = 0, fadeOut = 0 } = layer
  const windowLength = frames(target, offset)
  const length = frames(samples, start)
  if (Math.abs(finite(pan)) > 1) throw new RangeError('Pan must be in [-1, 1]')
  const volume = amplitude(gain)
  const left = volume * (1 - Math.max(0, pan))
  const right = volume * (1 + Math.min(0, pan))
  const readLevel = levelReader(layer.level)
  const attack = fadeFrames(fadeIn, length)
  const release = fadeFrames(fadeOut, length)
  const releaseStart = length - release

  // Only the intersecting samples contribute to this window.
  validateSamples(
    samples.subarray(Math.max(0, offset - start) * 2, Math.max(0, offset - start + windowLength) * 2)
  )
  validateSamples(target)

  // Intersect in layer frames so clipping never restarts a fade or envelope.
  const delta = offset - start
  const first = Math.max(0, delta)
  const end = Math.min(length, delta + windowLength)
  let dest = (first - delta) * 2
  for (let i = first; i < end; i++, dest += 2) {
    let scale = readLevel(i)
    if (i < attack) scale *= fade(i, attack)
    if (i >= releaseStart) scale *= 1 - fade(i - releaseStart, release)
    target[dest] = finite(target[dest]! + samples[i * 2]! * left * scale)
    target[dest + 1] = finite(target[dest + 1]! + samples[i * 2 + 1]! * right * scale)
  }
}

function pcm16(value: number): number {
  const scaled = Math.max(-1, Math.min(1, finite(value))) * 32767
  const lower = Math.floor(scaled)
  const half = lower + 0.5
  return scaled > half || (scaled === half && lower % 2 !== 0) ? lower + 1 : lower
}

export function masterPcm(
  input: Float64Array,
  offset: number,
  level?: Envelope,
  drive?: number,
  outputGain = 0
): Buffer {
  const length = frames(input, offset)
  const readLevel = levelReader(level)
  if (drive !== undefined) finite(drive)
  const gain = amplitude(outputGain)
  const pcm = Buffer.allocUnsafe(input.length * 2)
  for (let i = 0; i < length; i++) {
    const scale = readLevel(offset + i)
    for (let j = i * 2; j < i * 2 + 2; j++) {
      const x = finite(input[j]! * scale)
      const y = drive === undefined ? x : Math.tanh(finite(x * drive))
      pcm.writeInt16LE(pcm16(y * gain), j * 2)
    }
  }
  return pcm
}

export function waveFile(pcm: Buffer): Buffer {
  if (pcm.length % PCM_FRAME_BYTES !== 0 || pcm.length > 0xffffffff - 36) {
    throw new RangeError('Invalid stereo PCM length for RIFF')
  }
  const wav = Buffer.allocUnsafe(44 + pcm.length)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + pcm.length, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(RATE, 24)
  wav.writeUInt32LE(RATE * PCM_FRAME_BYTES, 28)
  wav.writeUInt16LE(PCM_FRAME_BYTES, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(pcm.length, 40)
  pcm.copy(wav, 44)
  return wav
}
