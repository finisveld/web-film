import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshot, remember, recall, cachePath } from '../dist/cache.js'
import { plan } from '../dist/index.js'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a local change invalidates both joins, a shared input invalidates every shot', (t) => {
  const dir = workspace(t)
  for (const name of ['entry', 'font', 'drawing']) writeFileSync(join(dir, name), 'a')
  const film = {
    entry: 'entry',
    inputs: ['font'],
    width: 640,
    height: 360,
    fps: 30,
    frameCount: 300,
    shots: Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      start: i * 60,
      end: (i + 1) * 60,
      inputs: i === 2 ? ['drawing'] : [],
    })),
  }
  const blocks = plan(film).blocks
  const keys = (profile = 'a') => blocks.map(snapshot(film, dir, profile).key)
  const before = keys()
  writeFileSync(join(dir, 'drawing'), 'b')
  assert.deepEqual(
    keys().map((key, i) => key === before[i]),
    [true, false, false, false, true]
  )
  const after = keys()
  assert.ok(keys('changed').every((key, i) => key !== after[i]))
  writeFileSync(join(dir, 'font'), 'b')
  assert.ok(keys().every((key, i) => key !== after[i]))
  film.inputs.push('missing')
  assert.throws(() => keys())
})

test('a truncated or corrupted cache record is a miss', (t) => {
  const dir = workspace(t)
  const key = 'f'.repeat(64)
  const file = join(dir, 'data')
  writeFileSync(file, 'xy')
  remember(dir, key, {
    file,
    offset: 0,
    meta: { sps: Buffer.of(7), pps: Buffer.of(8), sampleSizes: [2], syncSamples: [1], mdatBytes: 2 },
  })
  assert.equal(recall(dir, key, 1).meta.mdatBytes, 2)
  assert.equal(recall(dir, key, 2), undefined)
  writeFileSync(cachePath(dir, key), 'incomplete')
  assert.equal(recall(dir, key, 1), undefined)
})
