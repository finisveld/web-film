import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compare, openSession, render, frames, compileProject, clip } from '../dist/index.js'
import config from '../examples/clock/web-film.config.mjs'

process.env.SEEK2MP4_GPU_RASTER = '0'
const original = fileURLToPath(new URL('../examples/clock/index.html', import.meta.url))
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  copyFileSync(original, join(dir, 'index.html'))
  const film = config({ quality: 'preview' })
  const opts = {
    dir,
    cache: join(dir, 'cache'),
    quality: 'preview',
    encoder: process.env.WEB_FILM_TEST_ENCODER || 'auto',
  }
  return { dir, film, opts }
}

test('render, compare every frame, seek and reconstruct a verified movie from cache', async (t) => {
  const { dir, film, opts } = setup(t)
  const session = openSession(film, opts)
  const output = join(dir, 'checked.mp4')
  try {
    const result = await session.render({ output, incremental: true, check: true })
    assert.equal(result.comparison?.exact, true, JSON.stringify(result))
    assert.equal(result.runs[0].frames, 150)
    assert.equal(result.outputFrames, 270)
    assert.equal(result.repeatedFrames, 120)
    const png = join(dir, 'frame.png')
    await session.render({ output: png, shot: 'tick', from: 29, to: 30 })
    const image = readFileSync(png)
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [film.width, film.height])
  } finally {
    await session.close()
  }
  const cached = join(dir, 'cached.mp4')
  const hit = await render(film, { output: cached, incremental: true }, opts)
  assert.equal(hit.encodedFrames, 0)
  assert.equal(hit.cachedFrames, 150)
  assert.ok(compare(output, cached, 270, 0).exact)
  const samples = await frames(film, { frames: [0, 179, 180, 209, 269], folder: join(dir, 'frames') }, opts)
  assert.ok(samples.results.every((r) => r.cached && r.encodedFrames === 0))
  for (const { frame, output } of samples.results) {
    const expected = execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-i',
        cached,
        '-vf',
        'select=eq(n\\,' + frame + ')',
        '-frames:v',
        '1',
        '-c:v',
        'png',
        '-f',
        'image2pipe',
        '-',
      ],
      { windowsHide: true }
    )
    assert.ok(expected.equals(readFileSync(output)), 'sample ' + frame)
  }
  const last = readFileSync(cached)
  await assert.rejects(render(film, { output: cached, shot: 'missing' }, opts))
  assert.ok(last.equals(readFileSync(cached)))
})

test('an incorrect hold is detected and the dense video survives', async (t) => {
  const { dir, film, opts } = setup(t)
  film.shots = []
  film.holds = [{ start: 0, end: 270 }]
  const output = join(dir, 'fallback.mp4')
  const result = await render(film, { output, incremental: true, check: true }, opts)
  assert.equal(result.comparison?.exact, false)
  assert.ok(result.comparison.first[0] >= 180)
  assert.match(result.fallback, /dense/)
  const dense = join(dir, 'dense.mp4')
  await render(film, { output: dense, dense: true }, opts)
  assert.ok(compare(output, dense, 270, 0).exact)
  const protectedJob = await render(film, { output: join(dir, 'again.mp4') }, opts)
  assert.match(protectedJob.fallback, /dense/)
  assert.equal(protectedJob.cachedFrames, 0)
  film.holds = [{ start: 0, end: 180 }]
  const corrected = await render(film, { output: join(dir, 'corrected.mp4'), check: true }, opts)
  assert.equal(corrected.comparison?.exact, true)
  assert.ok(corrected.manifest)
})

test('a local drawing edit invalidates both transitions and leaves distant shots cached', async (t) => {
  const { dir, film, opts } = setup(t)
  const output = join(dir, 'sliced.mp4')
  const asset = join(dir, 'figure.js')
  writeFileSync(asset, 'window.ink = "red"')
  const html = readFileSync(original, 'utf8')
    .replace('<body>', '<body><script src="./figure.js"></script>')
    .replace(
      'const elapsed =',
      "document.body.style.color = frame>=120 && frame<180 ? window.ink : ''; const elapsed ="
    )
  writeFileSync(join(dir, 'index.html'), html)
  film.holds = []
  film.shots = Array.from({ length: 5 }, (_, i) => ({
    id: String(i),
    start: i * 60,
    end: Math.min(270, (i + 1) * 60),
    inputs: i === 2 ? ['figure.js'] : [],
  }))
  await render(film, { output, incremental: true }, opts)
  writeFileSync(asset, 'window.ink = "blue"')
  const next = await render(film, { output, incremental: true, check: true }, opts)
  assert.equal(next.cachedFrames, 90)
  assert.equal(next.runs[0].frames, 180)
  assert.equal(next.comparison?.exact, true, JSON.stringify(next))
})

test('fractional and triple scale transforms cover every decoded corner', async (t) => {
  const { dir, opts } = setup(t)
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><style>
    html {background:conic-gradient(#00ff00 0 90deg,#0000ff 90deg 180deg,#ffff00 180deg 270deg,#ff0000 270deg);height:100%}
    </style><script>window.film={seekFrame(){}}</script>`
  )
  for (const density of [1.5, 3]) {
    const width = 320 * density,
      height = 180 * density
    const output = join(dir, 'corners.png')
    await render(
      {
        entry: 'index.html',
        viewport: { width: 320, height: 180, scale: 'transform' },
        width,
        height,
        fps: 30,
        frameCount: 1,
      },
      { output },
      opts
    )
    const pixels = execFileSync(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', output, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
      { windowsHide: true, maxBuffer: width * height * 4 }
    )
    const color = (x, y) => {
      const i = (y * width + x) * 3
      return Array.from(pixels.subarray(i, i + 3), (v) => (v > 128 ? 1 : 0)).join('')
    }
    assert.deepEqual(
      [color(5, 5), color(width - 6, 5), color(5, height - 6), color(width - 6, height - 6)],
      ['100', '010', '110', '001']
    )
  }
})

test('compiled browser scenes support a repeated placement, trim and a partial proof', async (t) => {
  const { dir, opts } = setup(t)
  writeFileSync(
    join(dir, 'scene.ts'),
    "export function draw({canvas,time,data}){ const c=canvas.getContext('2d');c.fillStyle='rgb('+data+',15,50)';c.fillRect(0,0,320,180);c.fillStyle='white';c.fillRect(Math.floor(time*40),30,60,120) }"
  )
  const scene = { id: 'walk', entry: 'scene.ts', duration: 2.5, data: 70 }
  const film = compileProject(
    {
      width: 320,
      height: 180,
      clips: [clip(scene), clip(scene, { id: 'again' }), clip(scene, { id: 'trim', trim: 1 })],
    },
    dir
  )
  const full = await render(film, { output: join(dir, 'scenes.mp4'), check: true }, opts)
  assert.equal(full.comparison?.exact, true, JSON.stringify(full))
  assert.equal(full.duplicateFrames, 75)
  const partial = await render(
    film,
    { from: 6, to: 171, output: join(dir, 'partial.mp4'), check: true },
    opts
  )
  assert.equal(partial.outputFrames, 165)
  assert.equal(partial.comparison?.exact, true, JSON.stringify(partial))
  assert.ok(partial.cachedFrames >= 60)
})

test('a mounted page follows new schedules across forward, reverse and repeated jobs', async (t) => {
  const { dir, film, opts } = setup(t)
  const session = openSession(film, { ...opts, batchSize: 1 })
  const paths = []
  try {
    for (const [i, from] of [120, 180, 0, 180, 240, 212, 240, 212].entries()) {
      const output = join(dir, 'warm-' + i + '.mp4')
      const r = await session.render({
        from,
        to: from + (from === 240 ? 30 : from === 212 ? 17 : 60),
        output,
        incremental: false,
      })
      assert.equal(r.runs[0].reusedPage, i > 0)
      paths.push(output)
    }
  } finally {
    await session.close()
  }
  assert.ok(compare(paths[0], paths[2], 60, 0).exact)
  assert.ok(compare(paths[1], paths[3], 60, 180).exact)
  assert.ok(compare(paths[4], paths[6], 30, 240).exact)
  assert.ok(compare(paths[5], paths[7], 17, 212).exact)
  assert.equal(compare(paths[0], paths[1], 60, 0).exact, false)
  const checked = await render(
    film,
    { output: join(dir, 'two.mp4'), check: true, incremental: false },
    { ...opts, batchSize: 1 }
  )
  assert.ok(checked.comparison?.exact)
})
