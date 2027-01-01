import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openSession, resolveProfile } from '../dist/index.js'

const browser = {
  backend: 'browser',
  entry: 'synthetic.js',
  width: 16,
  height: 16,
  fps: 24,
  frameCount: 24,
}
const canvas = {
  ...browser,
  backend: 'canvas',
  shots: [
    {
      id: 'shot',
      start: 0,
      end: browser.frameCount,
      source: { id: 'scene', entry: 'scene.js', duration: 1, offset: 0, rate: 1 },
    },
  ],
}

test('concurrent closes wait for the same cleanup and prevent immediate reuse', async () => {
  const session = openSession(browser, { encoder: 'x264' })
  const order = []
  const first = session.close().then(() => order.push('first'))
  const second = session.close().then(() => order.push('second'))
  await Promise.all([
    first,
    second,
    assert.rejects(session.render({ output: 'unused.mp4' }), /while open/),
    assert.rejects(session.warm({}), /while open/),
  ])
  assert.deepEqual(order, ['first', 'second'])
  await session.close()
})

test('a rejected close during a job does not close the session', async () => {
  const session = openSession(browser, { encoder: 'x264' })
  try {
    const invalid = () => session.render({ output: 'unused.mp4', dense: true, incremental: true })
    const busy = invalid()
    await Promise.all([
      assert.rejects(session.close(), /Await the current render/),
      assert.rejects(busy, /Choose dense or incremental/),
    ])
    await assert.rejects(invalid(), /Choose dense or incremental/)
  } finally {
    await session.close()
  }
})

function settings(film, options = {}) {
  return resolveProfile(film, { ...options, encoder: 'x264' }).settings
}

for (const [film, defaultWorkers, maxWorkers] of [
  [canvas, 1, 8],
  [browser, 2, 32],
]) {
  test(`${film.backend} defaults to ${defaultWorkers} and honors 1 through ${maxWorkers} workers`, () => {
    assert.equal(settings(film).workers, defaultWorkers)
    for (let workers = 1; workers <= maxWorkers; workers++)
      assert.equal(settings(film, { workers }).workers, workers)
  })

  test(`${film.backend} rejects fractional and out-of-range worker counts`, () => {
    for (const workers of [0, 1.5, maxWorkers + 1])
      assert.throws(() => settings(film, { workers }), /Invalid workers/)
  })
}

test('projects can opt into a measured worker count without changing native picture keys', () => {
  const film = { ...canvas, encoding: { workers: 4 } }
  assert.equal(settings(film).workers, 4)
  assert.equal(settings(film, { workers: 1 }).workers, 1)
  const profile = (f) => resolveProfile(f, { encoder: 'nvenc' }).profile
  assert.deepEqual(profile(film), profile(canvas))
  assert.throws(() => settings({ ...canvas, encoding: { workers: 9 } }), /Invalid workers/)
  assert.notDeepEqual(profile({ ...browser, encoding: { workers: 4 } }), profile(browser))
})

test('QP respects film defaults and overrides within 0 through 51', () => {
  const film = { ...canvas, encoding: { qp: 18 } }
  assert.equal(settings(canvas).qp, 11)
  assert.equal(settings(film).qp, 18)
  for (const qp of [0, 51]) assert.equal(settings(film, { qp }).qp, qp)
  for (const qp of [-1, 1.5, 52]) assert.throws(() => settings(film, { qp }), /Invalid QP/)
})

test('preview-only films require explicit preview quality', () => {
  const film = { ...canvas, previewOnly: true }
  assert.throws(() => settings(film), /preview-only/)
  assert.throws(() => settings(film, { quality: 'master' }), /preview-only/)
  assert.equal(settings(film, { quality: 'preview' }).preset, 'balanced')
})
