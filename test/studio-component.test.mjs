import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { componentTimeline, createComponentStudio } from '../dist/studio-runtime.js'
import { studio } from '../examples/studio/web-film.config.mjs'

const scene = {
  id: 'one',
  label: 'One',
  chapter: 'First',
  hold: 700,
  travel: 300,
  parameters: {
    zoom: {
      min: 0,
      max: 4,
      value: 1,
      keys: [
        { ms: 0, value: 0, ease: 'smooth' },
        { ms: 400, value: 4, ease: 'hold' },
        { ms: 600, value: 1 },
        { ms: 900, value: 4 },
      ],
    },
  },
}

test('local samples are absolute, reversible and serialized across asynchronous component lifetimes', async () => {
  const events = []
  const samples = []
  async function mount({ id, signal }) {
    events.push('mount ' + id)
    return {
      async seek({ time, localTime, duration, progress, parameters }) {
        assert.equal(signal.aborted, false)
        assert.equal(progress, localTime / duration)
        await Promise.resolve()
        samples.push([time, localTime, parameters.zoom])
      },
      async dispose() {
        await Promise.resolve()
        assert.equal(signal.aborted, true)
        events.push('release ' + id)
      },
    }
  }
  const stage = createComponentStudio([
    { ...scene, mount },
    { ...scene, id: 'two', chapter: 'Second', mount },
  ])
  await Promise.all([100, 500, 750, 1000, 1750, 2000, 100].map((ms) => stage.seek(ms)))
  assert.deepEqual(samples, [
    [100, 100, 0.625],
    [500, 500, 4],
    [750, 750, 2.5],
    [1000, 0, 0],
    [1750, 750, 2.5],
    [2000, 1000, 4],
    [100, 100, 0.625],
  ])
  await stage.dispose()
  await stage.dispose()
  assert.deepEqual(events, [
    'mount one',
    'release one',
    'mount two',
    'release two',
    'mount one',
    'release one',
  ])
  await assert.rejects(stage.seek(0), /closed/)
})

test('drafts ripple chapter starts and restore the saved baseline without aliasing caller state', async () => {
  const first = { hold: 1100, travel: 300 }
  const mount = () => ({ seek() {} })
  const stage = createComponentStudio(
    [
      { ...scene, mount },
      { ...scene, id: 'two', mount },
    ],
    { one: first }
  )
  first.hold = 999
  assert.equal(stage.timeline().chapters[1].ms, 1400)
  const draft = { one: { hold: 1300, travel: 200, parameters: { zoom: { value: 3, keys: [] } } } }
  await stage.edit(draft)
  const view = stage.timeline()
  assert.equal(view.scenes[0].parameters.zoom.value, 3)
  assert.equal(view.chapters[1].ms, 1500)
  view.scenes[0].hold = draft.one.hold = 1
  assert.equal(stage.timeline().scenes[0].hold, 1300)
  await assert.rejects(stage.edit({ one: { hold: 100, travel: 0 } }), /keyframe/)
  assert.equal(stage.timeline().scenes[0].hold, 1300)
  await stage.edit({})
  assert.equal(stage.timeline().scenes[0].hold, 1100)
  assert.equal(stage.timeline().scenes[0].parameters.zoom.keys.length, 4)
  await stage.dispose()
})

test('rejects invalid timings, unknown edits and invalid keyframes', () => {
  const patch = { hold: 1000, travel: 0 }
  assert.throws(() => componentTimeline([scene, scene]), /unique/)
  assert.throws(() => componentTimeline([{ ...scene, editable: false }], { one: patch }), /Read-only/)
  assert.throws(() => componentTimeline([scene], { unknown: patch }), /Unknown/)
  for (const edits of [
    { hold: 0, travel: 0 },
    { hold: -1, travel: 1200 },
    { hold: NaN, travel: 0 },
    { hold: 200 },
    { ...patch, source: 'override' },
    { ...patch, parameters: { newKey: { value: 1 } } },
    ...[
      { value: 5 },
      { value: null },
      { value: 1, min: -2 },
      ...[
        [{ ms: 0, value: 1, ease: 'unknown' }],
        [{ ms: 0, value: 5 }],
        [{ ms: -1, value: 1 }],
        [
          { ms: 10, value: 1 },
          { ms: 10, value: 1 },
        ],
        [{ ms: 1001, value: 1 }],
      ].map((keys) => ({ value: 1, keys })),
    ].map((zoom) => ({ ...patch, parameters: { zoom } })),
  ])
    assert.throws(() => componentTimeline([scene], { one: edits }))
})

test('a failed seek is disposed before retry and close aborts a pending mount', async () => {
  let n = 0,
    released = 0
  const started = Promise.withResolvers()
  const stage = createComponentStudio([
    {
      ...scene,
      async mount({ signal }) {
        if (++n === 3) {
          started.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', resolve))
        }
        return {
          seek() {
            if (n === 1) throw Error('load error')
          },
          dispose() {
            released++
          },
        }
      },
    },
    {
      ...scene,
      id: 'two',
      mount: () => {
        throw Error('cannot mount')
      },
    },
  ])
  await assert.rejects(stage.seek(0), /load error/)
  await stage.seek(0)
  assert.equal(n, 2)
  await assert.rejects(stage.seek(1000), /cannot mount/)
  const loading = stage.seek(1)
  await started.promise
  const closing = stage.dispose()
  await assert.rejects(loading, { name: 'AbortError' })
  await closing
  assert.equal(released, 3)
})

test('example persists only validated overrides and guards stale revisions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-components-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'overrides.json')
  writeFileSync(file, '{}')
  const config = studio({ dir })
  const before = config.getRevision()
  const changes = { open: { hold: 4400, travel: 600, parameters: { tilt: { value: 30, keys: [] } } } }
  const after = await config.save(changes, before)
  assert.notEqual(before, after)
  assert.equal(JSON.parse(readFileSync(file)).open.parameters.tilt.value, 30)
  await assert.rejects(config.save({}, before), /changed/)
  await assert.rejects(config.save({ open: { hold: 10, travel: 10 } }, after), /keyframe/)
  assert.equal(config.getRevision(), after)
  await config.save({ open: { hold: 4500, travel: 500 } }, after)
  assert.equal(JSON.parse(readFileSync(file)).open.parameters.tilt.value, 30)
})
