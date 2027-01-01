import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import {
  CacheStore,
  compileProject,
  clip,
  openSession,
  render,
  compare,
  proof,
  master,
  analyze,
  frames,
  warm,
  summarize,
} from '../dist/index.js'
const encoder = process.env.WEB_FILM_TEST_ENCODER || 'x264'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'film-canvas-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, 'surface.mjs'),
    'export function createSurface({width,height}){const bytes=new Uint8Array(width*height*4);return {data(){return bytes}}}'
  )
  writeFileSync(join(dir, 'colors.js'), 'export const ink=7')
  writeFileSync(
    join(dir, 'draw.js'),
    "import {ink} from './colors.js';export function draw({canvas,localFrame,data}){canvas.data().fill(data+localFrame+ink)}"
  )
  const a = { id: 'a', entry: 'draw.js', duration: 2.55, data: 1 }
  const b = { id: 'b', entry: 'draw.js', duration: 4.5, data: 51 }
  const project = {
    name: 'test',
    backend: 'canvas',
    entry: 'surface.mjs',
    inputs: ['surface.mjs'],
    clips: [clip(a), clip(b)],
    width: 160,
    height: 90,
    fps: 20,
  }
  const file = join(dir, 'film.json')
  const film = compileProject(project, dir)
  writeFileSync(file, JSON.stringify(film))
  return { dir, film, file, opts: { dir, encoder, cache: join(dir, 'cache'), batchSize: 1 }, project }
}
test('every close caller observes a surface disposal failure after delivery', async (t) => {
  const { dir, project, opts } = setup(t)
  writeFileSync(
    join(dir, 'surface.mjs'),
    `export function createSurface({width,height}) {
      const bytes = new Uint8Array(width * height * 4)
      return {
        data() { return bytes },
        async dispose() { throw Error('Surface disposal failed') }
      }
    }`
  )
  const output = join(dir, 'delivered.mp4')
  const film = compileProject(project, dir)
  const options = { ...opts, workers: 1 }
  const session = openSession(film, options)
  const range = { from: 0, to: 40, incremental: true }
  try {
    const fresh = await session.render({ ...range, output })
    assert.equal(fresh.encodedFrames, 40)
    const delivered = readFileSync(output)
    assert.ok(delivered.length)
    const [first, second] = await Promise.allSettled([session.close(), session.close()])
    assert.equal(first.status, 'rejected')
    assert.match(first.reason.message, /Surface disposal failed/)
    assert.equal(second.status, 'rejected')
    assert.equal(second.reason, first.reason)
    assert.deepEqual(readFileSync(output), delivered)
    await assert.rejects(session.close(), /Surface disposal failed/)
  } finally {
    await session.close().catch(() => {})
  }
  // A fresh session can assemble the delivered block without opening the failing surface.
  const next = await render(film, { ...range, output: join(dir, 'cached.mp4') }, options)
  assert.equal(next.strategy, 'reuse')
  assert.equal(next.encodedFrames, 0)
  assert.equal(next.cachedFrames, 40)
  assert.ok(compare(output, next.output, 40, 0).exact)
})

test('comparison rejects missing and extra frames even if every pixel is identical', (t) => {
  const { dir } = setup(t)
  const solid = (frames) => {
    const out = join(dir, frames + '.mp4')
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x90:r=12',
        '-frames:v',
        String(frames),
        '-c:v',
        'libx264',
        '-bf',
        '0',
        '-pix_fmt',
        'yuv420p',
        out,
      ],
      { windowsHide: true }
    )
    return out
  }
  const full = solid(12)
  assert.ok(compare(full, full, 12, 37).exact)
  const fragmented = join(dir, 'fragmented.mp4')
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-i',
      full,
      '-c',
      'copy',
      '-movflags',
      '+frag_keyframe+empty_moov',
      fragmented,
    ],
    { windowsHide: true }
  )
  assert.ok(compare(fragmented, full, 12, 37).exact)
  assert.throws(() => compare(fragmented, full, 11, 37), /frame count/)
  for (const other of [solid(11), solid(13)]) {
    for (const [a, b] of [
      [full, other],
      [other, full],
    ]) {
      assert.throws(() => compare(a, b, 12, 37), /frame count|Incomplete decoded frame comparison/)
    }
  }
})

test('irregular cuts adopt the validated stream and fresh chunks match independent batches', async (t) => {
  const { dir, film, opts } = setup(t)
  const options = { ...opts, batchSize: 64 }
  const first = await render(film, { output: join(dir, 'continuous.mp4') }, options)
  assert.equal(first.strategy, 'continuous')
  assert.equal(first.runs.length, 1)
  assert.equal(first.timings.assemblyMs, 0)
  const byBlock = await render(film, { output: join(dir, 'individual.mp4'), incremental: false }, opts)
  assert.ok(byBlock.runs.length > 1)
  assert.ok(compare(first.output, byBlock.output, film.frameCount, 0).exact)
  film.shots[0].source.data = 39
  const serial = analyze(film, {}, options)
  const parallel = analyze(film, {}, { ...options, workers: 2 })
  assert.equal(serial.estimate.batches, 1)
  assert.equal(parallel.cachedFrames, 90)
  assert.equal(parallel.revision, serial.revision)
  assert.equal(parallel.estimate.batches, 0)
  assert.equal(parallel.estimate.captureMs, null)
  const edit = await render(film, { output: join(dir, 'edited.mp4'), check: true }, options)
  assert.equal(edit.strategy, 'incremental')
  assert.equal(edit.cachedFrames, 90)
  assert.ok(edit.comparison.exact)
  const reused = await render(film, { output: join(dir, 'reused.mp4') }, options)
  assert.equal(reused.strategy, 'reuse')
  assert.equal(reused.encodedFrames, 0)
  assert.ok(compare(edit.output, reused.output, film.frameCount, 0).exact)
})
test('checkpoints count repeated placements only after their source is reusable', async (t) => {
  const { dir, project, opts } = setup(t)
  const a = { ...project.clips[0].scene, duration: 2 }
  const b = { ...project.clips[1].scene, duration: 2 }
  const film = compileProject({ ...project, clips: [clip(a), clip(b), clip(b, { id: 'repeat' })] }, dir)
  const output = join(dir, 'repeat.mp4')
  const checkpoints = []
  const onCheckpoint = ({ frames, total }) => checkpoints.push([frames, total])
  const first = await render(film, { output, onCheckpoint }, opts)
  assert.deepEqual(checkpoints, [
    [40, 120],
    [120, 120],
  ])
  assert.equal(first.encodedFrames, 80)
  assert.equal(first.duplicateFrames, 40)

  checkpoints.length = 0
  film.shots[0].source.data = 12
  const changed = await render(film, { output, onCheckpoint }, opts)
  assert.deepEqual(checkpoints, [[120, 120]])
  assert.equal(changed.cachedFrames, 40)
  assert.equal(changed.duplicateFrames, 40)
  assert.equal(changed.encodedFrames, 40)
})

test('native provider resumes a canceled export and validates a clean second process', async (t) => {
  const { dir, film, file, opts } = setup(t)
  const out = join(dir, 'result.mp4')
  const abort = new AbortController()
  writeFileSync(out, 'last release')
  await assert.rejects(
    render(
      film,
      {
        output: out,
        signal: abort.signal,
        onCheckpoint() {
          abort.abort()
        },
      },
      opts
    ),
    { name: 'AbortError' }
  )
  assert.equal(readFileSync(out, 'utf8'), 'last release')
  const args = ['dist/cli.js', 'render', '-c', file, '-o', out, '--encoder', encoder, '--json']
  const env = { ...process.env, WEB_FILM_CACHE: opts.cache, SEEK2MP4_GPU_RASTER: '0' }
  const restored = JSON.parse(
    execFileSync(process.execPath, args, { env, windowsHide: true, encoding: 'utf8' })
  )
  assert.equal(restored.cachedFrames, 40)
  assert.equal(restored.encodedFrames, film.frameCount - 40)
  const next = JSON.parse(execFileSync(process.execPath, args, { env, windowsHide: true, encoding: 'utf8' }))
  assert.equal(next.cachedFrames, film.frameCount)
  assert.equal(next.encodedFrames, 0)
  const check = await render(film, { output: join(dir, 'checked.mp4'), check: true }, opts)
  assert.equal(check.comparison?.exact, true, JSON.stringify(check))
  assert.equal(analyze(film, {}, opts).lastDecoded.id, check.manifest.id)
  assert.equal(analyze(film, { from: 1 }, opts).lastDecoded, undefined)
  await render(film, { output: join(dir, 'reassembled.mp4') }, opts)
  assert.equal(analyze(film, {}, opts).lastDecoded.id, check.manifest.id)
  assert.ok(compare(out, check.output, film.frameCount, 0).exact)
})
test('concurrent exports share claims and verify objects after an interrupted write', async (t) => {
  const { dir, film, file, opts } = setup(t)
  const job = (out) =>
    new Promise((ok, fail) => {
      const child = spawn(
        process.execPath,
        ['dist/cli.js', 'render', '-c', file, '-o', join(dir, out), '--encoder', encoder, '--json'],
        {
          windowsHide: true,
          env: { ...process.env, WEB_FILM_CACHE: opts.cache, SEEK2MP4_GPU_RASTER: '0' },
        }
      )
      let log = '',
        err = ''
      child.stdout.on('data', (b) => (log += b))
      child.stderr.on('data', (b) => (err += b))
      child.on('error', fail)
      child.on('close', (code) => (code ? fail(Error(err)) : ok(JSON.parse(log))))
    })
  const [one, two] = await Promise.all([job('a.mp4'), job('b.mp4')])
  assert.equal(one.encodedFrames + two.encodedFrames, film.frameCount)
  assert.ok(compare(one.output, two.output, film.frameCount, 0).exact)
  const store = new CacheStore(opts.cache)
  try {
    const { action, start, end } = store.manifest(one.manifest.id).references[0]
    writeFileSync(store.lookup(action, end - start).piece.file, 'broken')
  } finally {
    store.close()
  }
  const repair = await job('c.mp4')
  assert.equal(repair.encodedFrames, 40)
  assert.ok(compare(one.output, repair.output, film.frameCount, 0).exact)
})
test('a changed dependency prevents later checkpoints and publication', async (t) => {
  const { dir, film, opts } = setup(t)
  const output = join(dir, 'safe.mp4')
  writeFileSync(output, 'last movie')
  await assert.rejects(
    render(
      film,
      {
        output,
        onCheckpoint() {
          writeFileSync(join(dir, 'colors.js'), 'export const ink=14')
        },
      },
      opts
    ),
    /changed/
  )
  assert.equal(readFileSync(output, 'utf8'), 'last movie')
})
process.env.SEEK2MP4_GPU_RASTER = '0'

test('a locked destination retains completed blocks without advancing the change baseline', async (t) => {
  const { dir, film, opts } = setup(t)
  const output = join(dir, 'locked.mp4')
  mkdirSync(output)
  writeFileSync(join(output, 'previous'), 'last release')
  await assert.rejects(render(film, { output }, opts), /rename/)
  assert.equal(readFileSync(join(output, 'previous'), 'utf8'), 'last release')
  const status = analyze(film, {}, opts)
  assert.ok(status.shots.every((s) => s.changed))
  assert.equal(status.newFrames, 0)
  const published = await render(film, { output: join(dir, 'ok.mp4') }, opts)
  assert.equal(published.encodedFrames, 0)
  assert.ok(analyze(film, {}, opts).shots.every((s) => !s.changed))
  assert.ok(analyze(film, {}, { ...opts, quality: 'preview' }).shots.every((s) => s.changed))
})

test('proof history is independent per shot, with exact local and global frame numbers', async (t) => {
  const { dir, film, opts } = setup(t)
  const first = await proof(film, { changed: true, limit: 1, handles: 0 }, opts)
  assert.equal(first.results.length, 1)
  assert.deepEqual(first.remaining, ['b'])
  const next = await proof(film, { changed: true, limit: 1, handles: 0 }, opts)
  assert.equal(next.results[0].shot, 'b')
  assert.ok(readFileSync(next.results[0].after).length > 20)
  assert.deepEqual((await proof(film, { changed: true }, opts)).results, [])
  const same = analyze(film, {}, opts)
  assert.equal(same.newFrames, 0)
  const sample = await frames(film, { frames: [0, 1], shot: 'b', folder: dir }, opts)
  assert.deepEqual(
    sample.results.map((s) => [s.frame, s.offset, s.encodedFrames]),
    [
      [51, 0, 0],
      [52, 1, 0],
    ]
  )
  film.shots[1].source.data = 78
  const one = await proof(film, { changed: true, handles: 0 }, opts)
  assert.equal(one.results.length, 1)
  assert.ok(readFileSync(one.results[0].diff).length > 20)
  assert.equal(one.results[0].shot, 'b')
  assert.ok(one.results[0].reasons.includes('scene data'))
})
test('bounded warming resumes without delivering a movie or clearing the proof queue', async (t) => {
  const { dir, film, opts } = setup(t)
  const one = await warm(film, { changed: true, limit: 1 }, opts)
  assert.equal(one.results[0].shot, 'a')
  assert.equal(one.results[0].timings.assemblyMs, 0)
  assert.ok(!('output' in one.results[0]))
  assert.deepEqual(one.remaining, ['b'])
  const two = await warm(film, { changed: true, limit: 1 }, opts)
  assert.equal(two.results[0].shot, 'b')
  assert.deepEqual((await warm(film, { changed: true }, opts)).results, [])
  const report = summarize(analyze(film, {}, opts), 1)
  assert.equal(report.newFrames, 0)
  assert.equal(report.changedCount, 2)
  assert.equal(report.changed.length, 1)
  const movie = await render(film, { output: join(dir, 'published.mp4') }, opts)
  assert.equal(movie.encodedFrames, 0)
  assert.equal(summarize(analyze(film, {}, opts)).changedCount, 0)
})
test('changing only a local mix reuses picture, and a bad finish preserves the last candidate', async (t) => {
  const { dir, film, opts } = setup(t)
  const output = join(dir, 'delivery.mp4')
  const audio = join(dir, 'silence.wav')
  const sound = (rate = 48000, duration = film.frameCount / film.fps) =>
    execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=' + rate + ':cl=stereo',
        '-t',
        String(duration),
        audio,
      ],
      { windowsHide: true }
    )
  sound()
  writeFileSync(
    join(dir, 'chapters.txt'),
    ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=7050\ntitle=Complete\n'
  )
  writeFileSync(join(dir, 'captions.srt'), '1\n00:00:00,000 --> 00:00:02,000\nSample\n')
  film.finish = {
    audio: 'silence.wav',
    metadata: 'chapters.txt',
    subtitles: 'captions.srt',
    language: 'eng',
    chapters: 1,
  }
  const first = await master(film, { output }, opts)
  assert.ok(first.runs.length && first.runs[0].paintMs >= 0 && first.runs[0].pipeMs >= 0)
  assert.ok(first.finishTimings.pictureMs > 0 && first.finishTimings.muxMs > 0)
  assert.equal(first.encodedFrames, film.frameCount)
  assert.deepEqual(first.checks, { frames: 141, chapters: 1, audio: 1, subtitles: 1 })
  const same = await master(film, { output }, opts)
  assert.ok(same.masterHit)
  assert.deepEqual(same.runs, [])
  assert.ok(Object.values(same.finishTimings).every((ms) => ms === 0))
  sound(44100)
  const mix = await master(film, { output }, opts)
  assert.equal(mix.encodedFrames, 0)
  assert.equal(mix.cachedFrames, 141)
  assert.equal(mix.masterHit, false)
  const last = readFileSync(output)
  writeFileSync(
    join(dir, 'invalid.mjs'),
    "import {writeFileSync} from 'node:fs';writeFileSync(process.argv[2],'invalid')"
  )
  film.finish.verify = ['invalid.mjs', '{master}']
  film.finish.inputs = []
  await assert.rejects(master(film, { output }, opts), /Verification modified/)
  assert.ok(last.equals(readFileSync(output)))
  delete film.finish.verify
  sound(48000, 0.35)
  film.shots[0].source.data = 33
  await assert.rejects(master(film, { output }, opts), /duration/)
  assert.ok(last.equals(readFileSync(output)))
  assert.deepEqual(
    analyze(film, {}, opts)
      .shots.filter((s) => s.changed)
      .map((s) => s.id),
    ['a']
  )
})
