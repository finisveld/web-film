import assert from 'node:assert/strict'
import test from 'node:test'
import { dialogueDuck, mixDialogue } from '../dist/audio-dialogue.js'

const duckOptions = { lead: 2, tail: 2, mergeGap: 4, attack: 4, release: 4, depth: 0.75 }

test('ducking uses the stronger overlapping ramp even after forward and backward seeks', () => {
  const takes = [
    { start: 32, end: 36 },
    { start: 10, end: 14 },
    { start: 20, end: 24 },
  ]
  const duck = dialogueDuck(takes, duckOptions)
  // Expanded spans [8,16] and [18,26] merge; the gap to [30,38] equals mergeGap.
  assert.deepEqual([4, 5, 6, 7, 8, 17].map(duck), [1, 0.8828125, 0.625, 0.3671875, 0.25, 0.25])
  assert.deepEqual([26, 27, 28, 29, 30].map(duck), [0.25, 0.3671875, 0.625, 0.3671875, 0.25])
  assert.deepEqual([38, 39, 40, 41, 42].map(duck), [0.25, 0.3671875, 0.625, 0.8828125, 1])
  assert.deepEqual(
    [5, 35, 28, 41, 0, 40, 27, 6].map(duck),
    [0.8828125, 0.25, 0.625, 0.8828125, 1, 0.625, 0.3671875, 0.625]
  )
})

test('empty takes stay at unity and zero ramps switch at the expanded boundaries', () => {
  assert.equal(dialogueDuck([], duckOptions)(0), 1)
  const duck = dialogueDuck([{ start: 6, end: 10 }], { ...duckOptions, attack: 0, release: 0 })
  assert.deepEqual([3, 4, 11, 12, 4, 3].map(duck), [1, 0.25, 0.25, 1, 0.25, 1])
})

test('dB gains and absolute-frame levels mix without hard clipping', () => {
  const options = { start: 4, musicLevel: (frame) => frame / 8, musicGain: -20, voiceGain: 20 }
  assert.deepEqual(mixDialogue(Float32Array.of(0.5, -0.5), Float32Array.of(0.125), options), {
    pcm: Float32Array.of(1.275, 1.225),
    peak: 1.275,
    limited: 0,
    scale: 1,
  })
})

test('out-of-order two-second blocks and a partial tail match the limited 48 kHz program', () => {
  const block = 2 * 48_000
  const frames = 2 * block + 317
  const takes = [
    { start: block - 24_000, end: block - 4 },
    { start: block - 12_000, end: block - 6_000 }, // Nested: must not shorten the outer take.
    { start: 2 * block - 12_000, end: frames },
  ]
  const music = new Float32Array(2 * frames)
  const voice = new Float32Array(frames)
  for (let i = 0; i < music.length; i++) music[i] = ((i % 127) - 63) / 256
  for (const { start, end } of takes) voice.fill(0.125, start, end)
  music.set([1, -0.5, 0.5, -1, 0.5, -0.5], 2 * (block - 1))
  music.set([1, -0.5], 2 * (frames - 1))
  voice[frames - 1] = 0.5

  const musicLevel = dialogueDuck(takes, { ...duckOptions, depth: 0.5 })
  const limiter = { threshold: 0.5, knee: 0.25 }
  const full = mixDialogue(music, voice, { musicLevel, limiter })
  // The release across the seam gives levels 0.578125, 0.75 and 0.921875.
  const left = 0.5 + 0.25 * Math.tanh(0.3125)
  const right = 0.5 + 0.25 * Math.tanh(1)
  assert.deepEqual(
    full.pcm.subarray(2 * (block - 1), 2 * (block + 2)),
    Float32Array.of(left, -left / 2, right / 2, -right, 0.4609375, -0.4609375)
  )
  assert.equal(full.peak, 0.5 + 0.25 * Math.tanh(2))
  assert.equal(full.limited, 3)

  for (const start of [2 * block, 0, block]) {
    const end = Math.min(start + block, frames)
    const part = mixDialogue(music.subarray(2 * start, 2 * end), voice.subarray(start, end), {
      start,
      musicLevel,
      limiter,
    })
    assert.deepEqual(part.pcm, full.pcm.subarray(2 * start, 2 * end))
    assert.equal(part.limited, 1)
  }
})

test('limiter links both channels, counts only frames above threshold and reports unrounded peak', () => {
  const music = Float32Array.of(0.25, -0.75, 0.25, -1.25, 1.25, -1)
  const voice = new Float32Array(3).fill(0.25)
  const originals = [music.slice(), voice.slice()]
  const result = mixDialogue(music, voice, { limiter: { threshold: 0.5, knee: 0.25 } })
  const rightLed = 0.5 + 0.25 * Math.tanh(2)
  const leftLed = (0.5 + 0.25 * Math.tanh(4)) / 1.5
  assert.deepEqual(result, {
    pcm: Float32Array.of(0.5, -0.5, 0.5 * rightLed, -rightLed, 1.5 * leftLed, -0.75 * leftLed),
    peak: 1.5 * leftLed,
    limited: 2,
    scale: 1,
  })
  assert.deepEqual([music, voice], originals)
})

test('normalization measures the rounded stereo sum and applies one float32 scale', () => {
  // The positive and negative sums land halfway between floats and round to 1 and -3.
  const music = Float32Array.of(0, 0, 0.75, -0.25, 0.5, -2.5)
  const voice = Float32Array.of(0, 0.25 + 2 ** -24, -0.5 - 2 ** -23)
  const scale = Math.fround(0.8 / 3)
  assert.deepEqual(mixDialogue(music, voice, { normalizePeak: 0.8 }), {
    pcm: Float32Array.of(0, 0, scale, 2 ** -24 * scale, -(2 ** -23) * scale, -3 * scale),
    peak: Math.fround(3 * scale),
    limited: 0,
    scale,
  })
  for (const peak of [0, 0.25]) {
    const quiet = Float32Array.of(0, peak)
    assert.deepEqual(mixDialogue(quiet, Float32Array.of(0), { normalizePeak: 0.8 }), {
      pcm: quiet,
      peak,
      limited: 0,
      scale: 1,
    })
  }
})

test('rejects mismatched frames, nonfinite values, invalid parameters and combined modes', () => {
  const music = new Float32Array(2)
  const voice = new Float32Array(1)
  assert.throws(() => mixDialogue(voice, voice), RangeError)
  assert.throws(() => mixDialogue(music, Float32Array.of(NaN)), RangeError)
  for (const options of [
    { start: 0.5 },
    { voiceGain: Infinity },
    { musicLevel: () => NaN },
    { limiter: { threshold: 0.8, knee: 0 } },
    { normalizePeak: 0 },
    { limiter: { threshold: 0.8, knee: 0.1 }, normalizePeak: 0.9 },
  ])
    assert.throws(() => mixDialogue(music, voice, options), RangeError)
  assert.throws(() => dialogueDuck([{ start: 4, end: 2 }], duckOptions), RangeError)
  assert.throws(() => dialogueDuck([], { ...duckOptions, attack: 1.5 }), RangeError)
})
