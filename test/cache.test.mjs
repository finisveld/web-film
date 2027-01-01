import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { snapshot } from '../dist/cache.js'
import { CacheStore, objectPath, storage } from '../dist/store.js'
import { compileProject, clip } from '../dist/index.js'
import { plan } from '../dist/index.js'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a new cache can enter WAL mode while another process finishes its first write', async (t) => {
  const dir = workspace(t)
  const writer = new DatabaseSync(join(dir, 'index-v2.sqlite'))
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads')
     import(workerData.module).then(({ CacheStore }) => {
       parentPort.postMessage('opening')
       const cache = new CacheStore(workerData.dir)
       require('node:assert/strict').equal(cache.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
       cache.close()
     })`,
    { eval: true, workerData: { dir, module: new URL('../dist/store.js', import.meta.url).href } }
  )
  try {
    writer.exec('CREATE TABLE first_writer(id INTEGER); BEGIN IMMEDIATE')
    await new Promise((resolve, reject) => {
      let release
      worker.once('message', () => {
        release = setTimeout(() => writer.exec('COMMIT'), 250)
      })
      worker.once('error', reject)
      worker.once('exit', (code) => {
        clearTimeout(release)
        if (code === 0) resolve()
        else reject(Error('Cache opener exited with code ' + code))
      })
    })
    assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0)
  } finally {
    await worker.terminate()
    writer.close()
  }
})

test('unnamed holds isolate bad boundaries without invalidating distant intervals', (t) => {
  const dir = workspace(t)
  writeFileSync(join(dir, 'page'), 'film')
  const film = {
    entry: 'page',
    inputs: [],
    width: 64,
    height: 64,
    fps: 5,
    frameCount: 50,
    holds: [
      { start: 0, end: 20 },
      { start: 30, end: 50 },
    ],
  }
  const before = snapshot(film, dir, 'a')
  const proof = plan(film, { from: 10, to: 20 }).blocks[0]
  assert.notEqual(before.key(proof), before.key(plan(film, {}, 2, true).blocks[0]))
  const far = plan(film).blocks.at(-1)
  film.holds[0].end = 10
  const after = snapshot(film, dir, 'a')
  assert.notEqual(before.full, after.full)
  assert.equal(before.key(far), after.key(far))
})

test('lossy scene data cannot alias valid values in the block cache', (t) => {
  const dir = workspace(t)
  writeFileSync(join(dir, 'draw.mjs'), 'export const draw = () => {}')
  const project = { width: 64, height: 64, clips: [clip({ id: 'a', entry: 'draw.mjs', duration: 1 })] }
  const film = compileProject(project, dir)
  const shot = film.shots[0],
    block = plan(film).blocks[0]
  const key = () => snapshot(film, dir, {}).key(block)
  const absent = key()
  shot.source.data = null
  assert.notEqual(absent, key())
  const aliased = Object.defineProperty({ x: 1 }, 'toJSON', { value: () => null })
  const getter = {
    get x() {
      throw Error('the getter must never run')
    },
  }
  const sparse = Object.assign(new Array(1), { extra: true })
  for (const value of [-0, [NaN], { x: undefined }, new Map(), new Array(2), aliased, getter, sparse]) {
    shot.source.data = value
    assert.throws(key, /JSON scene data/)
  }
})

test('a dynamic module cannot bypass the scene graph', (t) => {
  const dir = workspace(t)
  writeFileSync(join(dir, 'dynamic.js'), 'export function draw({data}){return import(data.module)}')
  const scene = { id: 'state', entry: 'dynamic.js', duration: 1 }
  assert.throws(
    () => compileProject({ width: 160, height: 90, clips: [clip(scene)] }, dir),
    /Unresolved scene dependency/
  )
})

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
  const store = new CacheStore(dir)
  try {
    const id = store.put(key, {
      file,
      offset: 0,
      meta: { sps: Buffer.of(7), pps: Buffer.of(8), sampleSizes: [2], syncSamples: [1], mdatBytes: 2 },
    })
    assert.equal(store.lookup(key, 1).piece.meta.mdatBytes, 2)
    assert.equal(store.lookup(key, 2), undefined)
    writeFileSync(objectPath(dir, id), 'incomplete')
    assert.equal(store.lookup(key, 1), undefined)
    assert.equal(store.stats().objects, 0)
  } finally {
    store.close()
  }
})
test('storage is content-addressed, protected by leases and pins, and has a disk reserve', (t) => {
  const dir = workspace(t)
  const file = join(dir, 'sample')
  writeFileSync(file, 'ab')
  const options = { ...storage(dir), minFreeBytes: 0 }
  const store = new CacheStore(options)
  const other = new CacheStore(options)
  try {
    const piece = {
      file,
      offset: 0,
      meta: { sps: Buffer.of(7), pps: Buffer.of(8), sampleSizes: [2], syncSamples: [1], mdatBytes: 2 },
    }
    assert.ok(store.claim('a'))
    assert.equal(other.claim('a'), false)
    const id = store.put('a', piece)
    assert.equal(store.put('b', piece), id)
    assert.equal(other.stats().objects, 1)
    assert.equal(other.prune(0, false).removed, 0)
    const { id: manifest } = store.publish({
      identity: { scope: 'test', version: 2, full: 'test' },
      references: [{ action: 'a', object: id, start: 0, end: 1 }],
    })
    store.pin(manifest)
    store.close()
    assert.equal(other.prune(0, false).removed, 0)
    other.db.exec('DELETE FROM actions')
    assert.equal(other.recover(manifest).restored, 1)
    assert.ok(other.has('a', 1))
    other.pin(manifest, false)
    assert.equal(other.prune(0, true).removed, 1)
    assert.equal(other.stats().objects, 1)
    assert.equal(other.prune(0, false).removed, 1)
    assert.equal(other.stats().actions, 0)
    const limited = new CacheStore({ ...options, minFreeBytes: Number.MAX_SAFE_INTEGER })
    try {
      assert.throws(() => limited.put('c', piece), /Insufficient/)
    } finally {
      limited.close()
    }
  } finally {
    store.close()
    other.close()
  }
})
test('transitive imports, local clocks, repositioning and sound-only revisions have distinct invalidation scopes', (t) => {
  const dir = workspace(t)
  writeFileSync(join(dir, 'number.js'), 'export const value=1')
  writeFileSync(join(dir, 'a.js'), "import {value} from './number.js';export function draw(){return value}")
  writeFileSync(join(dir, 'b.js'), 'export function draw(){}')
  const a = { id: 'first', entry: 'a.js', duration: 4 }
  const b = { id: 'second', entry: 'b.js', duration: 2 }
  function keys(clips, audio = 'mix.wav') {
    const film = compileProject({ clips, width: 160, height: 90, finish: { audio } }, dir)
    const before = snapshot(film, dir, {})
    return plan(film).blocks.map(before.key)
  }
  const base = keys([clip(a), clip(b)])
  assert.deepEqual(keys([clip(b), clip(a)]), [base[2], base[0], base[1]])
  assert.deepEqual(keys([clip(a), clip(b)], 'new.wav'), base)
  assert.notEqual(keys([clip({ ...b, duration: { ticks: 119, rate: 60 } }), clip(a)])[1], base[0])
  assert.notEqual(keys([clip(a, { rate: 2 })])[0], base[0])
  const title = keys([clip(a, { data: 'caption' }), clip(b)])
  assert.equal(title[2], base[2])
  assert.notEqual(title[0], base[0])
  writeFileSync(join(dir, 'number.js'), 'export const value=3')
  const changed = keys([clip(a), clip(b)])
  assert.equal(changed[2], base[2])
  assert.notEqual(changed[0], base[0])
})
