import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clip, compileProject, master } from '../dist/index.js'

process.env.SEEK2MP4_GPU_RASTER = '0'
const encoder = process.env.WEB_FILM_TEST_ENCODER || 'x264'

function ffmpeg(...args) {
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { windowsHide: true })
}

function assertTone(output, hz) {
  // Count rising zero crossings in the middle half-second, away from AAC padding.
  const pcm = ffmpeg(
    '-i',
    output,
    '-map',
    '0:a:0',
    '-ss',
    '0.25',
    '-t',
    '0.5',
    '-ac',
    '1',
    '-f',
    's16le',
    '-'
  )
  let cycles = 0
  for (let i = 2; i < pcm.length; i += 2) {
    if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) cycles++
  }
  assert.ok(Math.abs(cycles * 2 - hz) < 10, `Expected ${hz} Hz, measured about ${cycles * 2} Hz`)
}

test('replacing audio in place reuses native picture and preserves the last good master on failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'film-audio-only-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, 'surface.mjs'),
    'export function createSurface({width,height}){const bytes=new Uint8Array(width*height*4);return {data(){return bytes}}}'
  )
  writeFileSync(
    join(dir, 'draw.js'),
    'export function draw({canvas,localFrame,data}){canvas.data().fill(data+localFrame*8)}'
  )
  const film = compileProject(
    {
      name: 'audio-only',
      backend: 'canvas',
      entry: 'surface.mjs',
      inputs: ['surface.mjs'],
      clips: [clip({ id: 'a', entry: 'draw.js', duration: 1, data: 16 })],
      width: 160,
      height: 90,
      fps: 20,
    },
    dir
  )
  film.finish = { audio: 'signal.wav' }
  const output = join(dir, 'delivery.mp4')
  const opts = { dir, encoder, cache: join(dir, 'cache'), batchSize: 1 }
  const publish = () => master(film, { output }, opts)
  const picture = () => ffmpeg('-i', output, '-map', '0:v:0', '-f', 'hash', '-').toString()
  const signal = (hz, duration = film.frameCount / film.fps) =>
    ffmpeg(
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${hz}:sample_rate=48000:duration=${duration},volume=0.08`,
      '-ac',
      '2',
      join(dir, film.finish.audio)
    )

  signal(503)
  const first = await publish()
  assert.equal(first.masterHit, false)
  assert.equal(first.encodedFrames, film.frameCount)
  const originalPicture = picture()
  assertTone(output, 503)

  signal(1217)
  const replacement = await publish()
  assert.equal(replacement.masterHit, false)
  assert.equal(replacement.encodedFrames, 0)
  assert.equal(replacement.cachedFrames, film.frameCount)
  assert.equal(picture(), originalPicture)
  assertTone(output, 1217)
  const lastGood = readFileSync(output)

  const third = await publish()
  assert.equal(third.masterHit, true)
  assert.equal(third.encodedFrames, 0)
  assert.equal(third.cachedFrames, film.frameCount)

  signal(1217, 0.1)
  await assert.rejects(publish(), /duration/)
  assert.ok(lastGood.equals(readFileSync(output)))
})
