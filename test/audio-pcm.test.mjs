import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addLayer, masterPcm, waveFile } from '../dist/audio-pcm.js'

const RATE = 48_000
const ones = (frames) => new Float32Array(frames * 2).fill(1)
const decode = (pcm) => Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2))

test('clips both ends and accumulates with dB gain and linear pan', () => {
  const target = new Float64Array(6).fill(1)
  addLayer(target, 10, {
    start: 9,
    samples: Float32Array.of(99, 99, 1, 2, 3, 4, 5, 6, 99, 99),
    gain: 20,
    pan: 0.25,
  })
  addLayer(target, 10, { start: 12, samples: Float32Array.of(8, 6, 99, 99), pan: -0.5 })
  addLayer(target, 10, { start: 13, samples: ones(1) })
  addLayer(target, 10, { start: 8, samples: ones(2) })
  assert.deepEqual([...target], [8.5, 21, 23.5, 41, 46.5, 64])
})

test('level interpolates in local seconds and holds both endpoints', () => {
  const target = new Float64Array(14)
  addLayer(target, 0, {
    start: -1,
    samples: ones(8),
    pan: -1,
    level: [
      [2 / RATE, 0.25],
      [4 / RATE, 0.75],
      [6 / RATE, 0.25],
    ],
  })
  const expected = [0.25, 0.25, 0.5, 0.75, 0.5, 0.25, 0.25]
  expected.forEach((value, i) => {
    assert.ok(Math.abs(target[2 * i] - value) < 1e-14)
    assert.equal(target[2 * i + 1], 0)
  })
})

test('inclusive sine-squared fades are complementary across a five-frame overlap', () => {
  const target = new Float64Array(22)
  addLayer(target, 0, { start: 0, samples: ones(8), fadeOut: 5 / RATE })
  const exit = [1, (2 + Math.SQRT2) / 4, 0.5, (2 - Math.SQRT2) / 4, 0]
  exit.forEach((value, i) => assert.ok(Math.abs(target[6 + 2 * i] - value) < 1e-14))
  addLayer(target, 0, { start: 3, samples: ones(8), fadeIn: 5 / RATE })
  assert.deepEqual(target, new Float64Array(22).fill(1))
})

test('a one-frame crossfade immediately hands both channels to the incoming clip', () => {
  const target = new Float64Array(2)
  addLayer(target, 1, { start: 0, samples: ones(2), fadeOut: 1 / RATE })
  assert.deepEqual([...target], [0, 0])
  addLayer(target, 1, { start: 1, samples: Float32Array.of(-0.5, 0.75), fadeIn: 1 / RATE })
  assert.deepEqual([...target], [-0.5, 0.75])
})

test('PCM is little endian, symmetric, clipped, and linear without drive', () => {
  const input = Float64Array.of(-1.25, 1.25, 0.5, -0.5)
  assert.equal(masterPcm(input, 0).toString('hex'), '0180ff7f004000c0')
  assert.deepEqual(masterPcm(new Float64Array(), 0), Buffer.alloc(0))
})

test('PCM rounds positive and negative half steps to even', () => {
  const steps = [0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 3.5, -3.5, 2.51, -2.51]
  const input = Float64Array.from(steps, (x) => x / 32767)
  assert.deepEqual(decode(masterPcm(input, 0)), [0, 0, 2, -2, 2, -2, 4, -4, 3, -3])
})

test('master uses absolute seconds before drive, then applies output dB', () => {
  const input = new Float64Array(10).fill(1)
  const level = [
    [1, 0],
    [1 + 4 / RATE, 2],
  ]
  const pcm = masterPcm(input, RATE, level, 2, -20)
  const expected = [0, 1, 2, 3, 4].map((x) => Math.round((32767 * Math.tanh(x)) / 10))
  assert.deepEqual(
    decode(pcm),
    expected.flatMap((x) => [x, x])
  )
  assert.deepEqual(masterPcm(input, RATE, [], 0), Buffer.alloc(20))
})

test('separately rendered windows match the full mix and PCM exactly', () => {
  const base = 2 ** 32 + 101
  const samples = Float32Array.from({ length: 84 }, (_, i) => Math.sin(0.7 * i))
  const layers = [
    {
      start: base - 4,
      samples,
      pan: 0.2,
      fadeIn: 17 / RATE,
      fadeOut: 12 / RATE,
      level: [
        [0, 0.2],
        [9 / RATE, 1],
        [34 / RATE, 0.6],
      ],
    },
    { start: base + 15, samples, gain: -3, fadeIn: 23 / RATE, fadeOut: 21 / RATE },
  ]
  const level = [
    [(base + 2) / RATE, 0.7],
    [(base + 40) / RATE, 1.2],
  ]
  function render(offset, length) {
    const mix = new Float64Array(length * 2)
    for (const layer of layers) addLayer(mix, offset, layer)
    return { mix, pcm: masterPcm(mix, offset, level, 1.7, -2) }
  }
  const full = render(base, 53)
  for (let i = 0; i < 53; i += 7) {
    const part = render(base + i, Math.min(7, 53 - i))
    assert.deepEqual(part.mix, full.mix.subarray(2 * i, 2 * (i + 7)))
    assert.deepEqual(part.pcm, full.pcm.subarray(4 * i, 4 * (i + 7)))
  }
})

test('only audible samples are validated and an invalid window leaves both channels intact', () => {
  const samples = Float32Array.of(0, NaN, 1, 2, 3, 4, Infinity, 0)
  const target = Float64Array.of(10, 20, 30, 40)
  addLayer(target, 101, { start: 100, samples })
  addLayer(target, 101, { start: 104, samples })
  assert.deepEqual([...target], [11, 22, 33, 44])
  // The last audible sample is invalid, so even the first frame must stay unchanged.
  samples[5] = NaN
  assert.throws(() => addLayer(target, 101, { start: 100, samples }), RangeError)
  assert.deepEqual([...target], [11, 22, 33, 44])
})

test('rejects non-finite samples, frame positions, controls and envelope points', () => {
  const target = new Float64Array(2)
  const layer = { start: 0, samples: ones(1) }
  for (const bad of [NaN, Infinity, -Infinity]) {
    for (const key of ['start', 'gain', 'pan', 'fadeIn', 'fadeOut']) {
      assert.throws(() => addLayer(target, 0, { ...layer, [key]: bad }), RangeError)
    }
    assert.throws(() => addLayer(target, bad, layer), RangeError)
    assert.throws(() => addLayer(target, 0, { ...layer, samples: Float32Array.of(1, bad, 0, 0) }), RangeError)
    assert.throws(() => addLayer(Float64Array.of(0, bad), 0, layer), RangeError)
    assert.throws(() => addLayer(target, 0, { ...layer, level: [[bad, 1]] }), RangeError)
    assert.throws(() => masterPcm(Float64Array.of(0, bad), 0, undefined, 1), RangeError)
    assert.throws(() => masterPcm(target, bad), RangeError)
    assert.throws(() => masterPcm(target, 0, [[1, bad]]), RangeError)
    assert.throws(() => masterPcm(target, 0, undefined, bad), RangeError)
    assert.throws(() => masterPcm(target, 0, undefined, undefined, bad), RangeError)
  }
})

test('rejects partial frames and ambiguous envelope segments', () => {
  const target = new Float64Array(2)
  assert.throws(() => addLayer(target, 0, { start: 0, samples: new Float32Array(1) }), RangeError)
  assert.throws(() => masterPcm(new Float64Array(3), 0), RangeError)
  assert.throws(() => masterPcm(target, 0.5), RangeError)
  assert.throws(
    () =>
      masterPcm(target, 0, [
        [1, 0],
        [1, 2],
      ]),
    RangeError
  )
})

test('WAVE wraps unmodified stereo PCM in a 44-byte RIFF header', () => {
  const pcm = Buffer.from([1, 2, 3, 4])
  const wav = waveFile(pcm)
  assert.equal(
    wav.subarray(0, 44).toString('hex'),
    '524946462800000057415645666d7420100000000100020080bb000000ee0200040010006461746104000000'
  )
  assert.deepEqual(wav.subarray(44), pcm)
  assert.equal(waveFile(Buffer.alloc(0)).length, 44)
  assert.throws(() => waveFile(Buffer.alloc(2)), RangeError)
})
