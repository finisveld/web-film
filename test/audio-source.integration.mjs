import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { decodeSource, processSource, validateProcess } from '../dist/audio-source.js'

function ffmpeg(args, input) {
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { input, windowsHide: true })
}

const probe = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { windowsHide: true })
const needsFFmpeg = { skip: probe.error?.code === 'ENOENT' && 'FFmpeg not installed' }

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'audio-source-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('decodeSource reports FFmpeg failures', (t) => {
  assert.throws(() => decodeSource(join(tempDir(t), 'missing.wav')), /FFmpeg failed/)
})

test('decodeSource resamples the first audio stream to 48 kHz stereo', needsFFmpeg, (t) => {
  const file = join(tempDir(t), 'two tracks.mka')
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0.25|-0.5:s=24000:d=0.25',
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0|0:s=48000:d=0.25',
    '-map',
    '0:a',
    '-map',
    '1:a',
    '-disposition:a:0',
    '0',
    '-disposition:a:1',
    'default',
    '-c:a',
    'pcm_f32le',
    file,
  ])
  const pcm = decodeSource(file)
  assert.ok(pcm instanceof Float32Array)
  assert.equal(pcm.length, 12_000 * 2)
  assert.ok(Math.abs(pcm[100] - 0.25) < 0.0001)
  assert.ok(Math.abs(pcm[101] + 0.5) < 0.0001)
})

test('frame slicing, reversal, swap and truncation leave the source intact', () => {
  const pcm = Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)
  const options = { inputDuration: 3 / 48_000 }
  const slice = processSource(pcm, 1, 2)
  assert.deepEqual([...slice], [3, 4, 5, 6])
  slice.fill(0)
  assert.deepEqual([...processSource(pcm, 1, 2, { ...options, reverse: true })], [7, 8, 5, 6])
  assert.deepEqual([...processSource(pcm, 1, 2, { ...options, swap: true })], [4, 3, 6, 5])
  assert.deepEqual([...processSource(pcm, 1, 2, { ...options, reverse: true, swap: true })], [8, 7, 6, 5])
  assert.deepEqual([...pcm], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(processSource(pcm, 5, 0).length, 0)
  for (const [skip, count] of [
    [-1, 1],
    [0, -1],
    [0.5, 1],
    [0, NaN],
    [4, 2],
  ]) {
    assert.throws(() => processSource(pcm, skip, count), RangeError)
  }
  assert.throws(() => processSource(pcm.subarray(1), 0, 1), /stereo/)
  assert.throws(() => processSource(pcm, 3, 1, options), /bounds/)
  assert.throws(() => processSource(pcm, 0, 4, options), /too short/)
})

test('validateProcess only permits bounded numeric filters and boolean flags', () => {
  validateProcess({ inputDuration: 1, reverse: false, swap: true, highpass: 60, tempo: [0.5, 2] })
  validateProcess({ inputDuration: 1, stretch: 1.2 })
  for (const value of [null, [], {}]) assert.throws(() => validateProcess(value))
  for (const inputDuration of [NaN, 0, Infinity, 1e-8, 1e9, '1']) {
    assert.throws(() => validateProcess({ inputDuration }))
  }
  for (const fields of [
    { filter: 'anull' },
    { swap: 1 },
    { reverse: 'false' },
    { highpass: '100,anull' },
    { highpass: 0 },
    { highpass: 24_000 },
    { highpass: NaN },
    { tempo: 1 },
    { tempo: [] },
    { tempo: [1, Infinity] },
    { tempo: [0.4] },
    { tempo: [2.1] },
    { stretch: 0 },
    { stretch: Infinity },
    { stretch: '1' },
    { tempo: [1], stretch: 1 },
  ])
    assert.throws(() => validateProcess({ inputDuration: 1, ...fields }))
  assert.throws(
    () => processSource(new Float32Array(2), 0, 1, { inputDuration: 1 / 48_000, af: 'anull' }),
    /Unknown/
  )
})

function compareFilters(options, filters) {
  const pcm = Float32Array.from({ length: 48_020 }, (_, i) => Math.sin(i * (i % 2 ? 0.03 : 0.05)))
  const reference = ffmpeg(
    ['-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-af', filters, '-f', 'f32le', 'pipe:1'],
    pcm.slice(10, 48_010)
  )
  const output = processSource(pcm, 5, 12_000, { inputDuration: 0.5, ...options })
  assert.equal(output.length, 24_000)
  assert.ok(
    Buffer.from(output.buffer, output.byteOffset, output.byteLength).equals(
      reference.subarray(0, output.byteLength)
    )
  )
}

test('highpass follows reverse and swap and precedes chained atempo', needsFFmpeg, () => {
  compareFilters(
    { reverse: true, swap: true, highpass: 220, tempo: [0.75, 1.2] },
    'areverse,pan=stereo|c0=c1|c1=c0,highpass=f=220:p=2,atempo=0.75,atempo=1.2'
  )
  assert.throws(
    () => processSource(new Float32Array(48_000), 0, 24_000, { inputDuration: 0.5, tempo: [2] }),
    /too short/
  )
})

test('stretch uses stereo-linked rubberband with mixed transients', needsFFmpeg, (t) => {
  if (!probe.stdout.includes('rubberband')) return t.skip('FFmpeg lacks rubberband')
  compareFilters({ stretch: 1.25 }, 'rubberband=tempo=1.2500000000:channels=together:transients=mixed')
})
