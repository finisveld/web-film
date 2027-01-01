import assert from 'node:assert/strict'
import test from 'node:test'
import { dialogueDuck, mixDialogue } from '../dist/audio-dialogue.js'

const duckOptions = { lead: 2, tail: 2, mergeGap: 4, attack: 4, release: 4, depth: 0.75 }

test('ducking is seekable and uses the stronger overlapping ramp at the merge boundary', () => {
  const takes = [
    { start: 32, end: 36 },
    { start: 10, end: 14 },
    { start: 20, end: 24 },
  ]
  const duck = dialogueDuck(takes, duckOptions)
  const levels = Array.from({ length: 43 }, (_, frame) => duck(frame))
  // Expanded spans [8,16] and [18,26] merge; the gap to [30,38] equals mergeGap.
  assert.deepEqual(levels.slice(4, 9), [1, 0.8828125, 0.625, 0.3671875, 0.25])
  assert.equal(levels[17], 0.25)
  assert.deepEqual(levels.slice(26, 31), [0.25, 0.3671875, 0.625, 0.3671875, 0.25])
  assert.deepEqual(levels.slice(38), [0.25, 0.3671875, 0.625, 0.8828125, 1])
  for (const frame of [29, 5, 42, 17, 27, 0, 29, 8, 28]) {
    assert.equal(duck(frame), levels[frame], `seek to frame ${frame}`)
  }
})

test('out-of-order blocks use absolute frames and match an unclipped full mix', () => {
  const music = new Float32Array(16).fill(0.5)
  const voice = new Float32Array(8).fill(0.125)
  const musicLevel = dialogueDuck([{ start: 10, end: 14 }], duckOptions)
  const block = (a, b) =>
    mixDialogue(music.subarray(2 * a, 2 * b), voice.subarray(a, b), {
      start: 4 + a,
      musicLevel,
      musicGain: -20,
      voiceGain: 20,
    })
  const full = block(0, 8)
  const last = block(3, 8)
  const first = block(0, 3)
  assert.equal(full.pcm[0], Math.fround(1.25 + 0.05))
  assert.equal(full.pcm[8], Math.fround(1.25 + 0.05 * 0.25))
  assert.deepEqual([...first.pcm, ...last.pcm], [...full.pcm])
  assert.equal(Math.max(first.peak, last.peak), full.peak)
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
  const music = Float32Array.of(0.75, -0.25, 0.5, -2.5)
  const voice = Float32Array.of(0.25 + 2 ** -24, -0.5 - 2 ** -23)
  const scale = Math.fround(0.8 / 3)
  assert.deepEqual(mixDialogue(music, voice, { normalizePeak: 0.8 }), {
    pcm: Float32Array.of(scale, 2 ** -24 * scale, -(2 ** -23) * scale, -3 * scale),
    peak: Math.fround(3 * scale),
    limited: 0,
    scale,
  })
  const quiet = Float32Array.of(0, -0.25)
  assert.deepEqual(mixDialogue(quiet, Float32Array.of(0), { normalizePeak: 0.8 }), {
    pcm: quiet,
    peak: 0.25,
    limited: 0,
    scale: 1,
  })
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
