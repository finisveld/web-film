import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

export type AudioProcess = {
  inputDuration: number
  highpass?: number
  reverse?: boolean
  swap?: boolean
  tempo?: number[]
  stretch?: number
}

const rate = 48_000
const frameBytes = 2 * Float32Array.BYTES_PER_ELEMENT
const maxBuffer = 2 ** 31 - 1
const maxDuration = Math.floor(maxBuffer / frameBytes) / rate
const fields = new Set(['inputDuration', 'highpass', 'reverse', 'swap', 'tempo', 'stretch'])

export function validateProcess(value: AudioProcess): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Audio process must be an object')
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !fields.has(key)) {
      throw new TypeError(`Unknown audio process field: ${String(key)}`)
    }
  }
  const { inputDuration, highpass, tempo, stretch } = value
  if (!Number.isFinite(inputDuration) || inputDuration < 1 / rate || inputDuration > maxDuration) {
    throw new RangeError('inputDuration must represent at least one frame and fit in the PCM buffer')
  }
  for (const key of ['reverse', 'swap'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      throw new TypeError(`${key} must be boolean`)
    }
  }
  if (highpass !== undefined && (!Number.isFinite(highpass) || highpass <= 0 || highpass >= rate / 2)) {
    throw new RangeError('highpass must be between 0 and 24000 Hz, exclusive')
  }
  if (tempo !== undefined && stretch !== undefined) {
    throw new TypeError('tempo and stretch cannot be combined')
  }
  if (tempo !== undefined) {
    if (!Array.isArray(tempo) || !tempo.length || tempo.length > 16) {
      throw new RangeError('tempo must be an array of 1 to 16 steps')
    }
    for (const speed of tempo) {
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) {
        throw new RangeError('Each tempo step must be between 0.5 and 2')
      }
    }
  }
  if (stretch !== undefined && (!Number.isFinite(stretch) || stretch < 0.01 || stretch > 100)) {
    throw new RangeError('stretch must be between 0.01 and 100')
  }
}

function ffmpeg(args: string[], input?: Float32Array): Float32Array {
  const { error, status, signal, stdout, stderr } = spawnSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-xerror', ...args, '-ar', String(rate), '-ac', '2', '-f', 'f32le', 'pipe:1'],
    { input, windowsHide: true, maxBuffer }
  )
  if (error) throw new Error(`FFmpeg failed: ${error.message}`, { cause: error })
  if (status !== 0) throw new Error(`FFmpeg failed (${signal ?? status}): ${stderr.toString().trim()}`)
  if (stdout.length % frameBytes) throw new Error('FFmpeg returned an incomplete stereo frame')
  return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / Float32Array.BYTES_PER_ELEMENT)
}

export function decodeSource(file: string): Float32Array {
  const pcm = ffmpeg(['-i', resolve(file), '-map', '0:a:0'])
  if (!pcm.length) throw new Error(`No audio decoded from ${file}`)
  return pcm
}

export function processSource(
  pcm: Float32Array,
  skip: number,
  count: number,
  process?: AudioProcess
): Float32Array {
  if (!(pcm instanceof Float32Array) || pcm.length % 2) throw new TypeError('Expected stereo float32 PCM')
  if (!Number.isSafeInteger(skip) || skip < 0 || !Number.isSafeInteger(count) || count < 0) {
    throw new RangeError('skip and count must be nonnegative integer frame counts')
  }
  if (process !== undefined) validateProcess(process)
  const frames = process ? Math.round(process.inputDuration * rate) : count
  if (skip + frames > pcm.length / 2) throw new RangeError('Source frame range out of bounds')
  const input = pcm.slice(skip * 2, (skip + frames) * 2)
  if (!process) return input

  if (process.reverse) input.reverse()
  // Reversing individual samples also swaps the channels of every frame.
  if (Boolean(process.reverse) !== Boolean(process.swap)) {
    for (let i = 0; i < input.length; i += 2) {
      ;[input[i], input[i + 1]] = [input[i + 1]!, input[i]!]
    }
  }
  const filters: string[] = []
  if (process.highpass !== undefined) filters.push(`highpass=f=${process.highpass}:p=2`)
  for (const speed of process.tempo ?? []) filters.push(`atempo=${speed}`)
  if (process.stretch !== undefined) {
    filters.push(`rubberband=tempo=${process.stretch.toFixed(10)}:channels=together:transients=mixed`)
  }
  const output = filters.length
    ? ffmpeg(
        ['-f', 'f32le', '-ar', String(rate), '-ac', '2', '-i', 'pipe:0', '-af', filters.join(',')],
        input
      )
    : input
  if (output.length < count * 2) {
    throw new RangeError(`Processed audio too short: got ${output.length / 2} frames, need ${count}`)
  }
  return output.length === count * 2 ? output : output.slice(0, count * 2)
}
