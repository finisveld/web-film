import assert from 'node:assert/strict'
import test from 'node:test'
import { createLayerCache } from '../dist/layers.js'

test('a static grid is shared across frames until a declared visual input changes', () => {
  const cache = createLayerCache(128)
  let draws = 0
  function grid({ width, height, theme }) {
    const key = JSON.stringify(['grid', width, height, theme])
    return cache.get(key, width * height * 4, () => ({ width, height, theme, draw: ++draws }))
  }

  const scene = { width: 4, height: 2, theme: 'day', frame: 0 }
  const first = grid(scene)
  assert.equal(grid({ ...scene, frame: 1 }), first)
  assert.notEqual(grid({ ...scene, theme: 'night' }), first)
  assert.notEqual(grid({ ...scene, width: 2, height: 4 }), first)
  assert.equal(grid(scene), first)
  assert.equal(draws, 3)
  assert.equal(cache.bytes, 96)
})

test('hits refresh recency and one large layer can evict multiple older layers', () => {
  const freed = []
  const cache = createLayerCache(10, (layer) => freed.push(layer.id))
  const layer = (id, bytes) => cache.get(id, bytes, () => ({ id }))
  const a = layer('a', 3)
  layer('b', 2)
  layer('c', 5)
  assert.equal(layer('a', 3), a)
  assert.deepEqual(freed, [])

  layer('d', 7)
  assert.deepEqual(freed, ['b', 'c'])
  assert.equal(cache.bytes, 10)
  assert.equal(cache.size, 2)
  assert.equal(layer('a', 3), a)
})

test('replacement, invalidation and clear release each owned surface exactly once', () => {
  const closed = []
  const cache = createLayerCache(16, (layer) => layer.close())
  const draw = (name) => ({ close: () => closed.push(name) })
  cache.get('grid', 4, () => draw('small'))
  cache.get('grid', 8, () => draw('large'))
  cache.get('labels', 4, () => draw('labels'))
  assert.equal(cache.bytes, 12)
  assert.deepEqual(closed, ['small'])
  assert.equal(cache.invalidate('grid'), true)
  assert.equal(cache.invalidate('grid'), false)
  assert.equal(cache.bytes, 4)
  cache.get('grid', 8, () => draw('rebuilt'))
  cache.clear()
  cache.clear()
  assert.deepEqual(closed, ['small', 'large', 'labels', 'rebuilt'])
  assert.equal(cache.bytes, 0)
  assert.equal(cache.size, 0)
})

test('a failed draw leaves the previous layer and byte count intact', () => {
  const cache = createLayerCache(8)
  const previous = cache.get('grid', 8, () => ({}))
  function fail() {
    throw Error('draw failed')
  }
  assert.throws(() => cache.get('grid', 4, fail), /draw failed/)
  assert.equal(
    cache.get('grid', 8, () => ({})),
    previous
  )
  assert.equal(cache.bytes, 8)
})

test('a factory can inspect the cache but cannot mutate it, even on a hit', () => {
  const cache = createLayerCache(8)
  const original = cache.get('grid', 4, () => ({}))
  function resize() {
    assert.equal(cache.size, 1)
    assert.equal(cache.bytes, 4)
    assert.throws(() => cache.get('grid', 4, () => ({})), /reentrant/i)
    assert.throws(() => cache.clear(), /reentrant/i)
    cache.invalidate('grid')
  }
  assert.throws(() => cache.get('grid', 8, resize), /reentrant/i)
  assert.equal(cache.bytes, 4)
  assert.equal(
    cache.get('grid', 4, () => ({})),
    original
  )
  assert.equal(cache.invalidate('grid'), true)
  assert.equal(cache.bytes, 0)
})

// Use declared costs only: these tests don't allocate pixel buffers.
const MiB = 1024 * 1024

test('clear during resize disposal cannot close the new surface before get returns', () => {
  const releases = []
  const cache = createLayerCache(12 * MiB, (layer) => {
    layer.closed = true
    releases.push([layer.id, cache.size, cache.bytes])
    if (layer.id === 'small') {
      assert.throws(() => cache.clear(), /reentrant/i)
      assert.throws(() => cache.invalidate('grid'), /reentrant/i)
    }
  })
  cache.get('grid', 4 * MiB, () => ({ id: 'small' }))
  cache.get('labels', 4 * MiB, () => ({ id: 'labels' }))
  const result = cache.get('grid', 8 * MiB, () => ({ id: 'large', closed: false }))

  assert.deepEqual(releases, [['small', 2, 12 * MiB]])
  assert.equal(result.closed, false)
  assert.equal(
    cache.get('grid', 8 * MiB, () => assert.fail('unexpected draw')),
    result
  )
  cache.clear()
  assert.equal(result.closed, true)
  assert.deepEqual(releases, [
    ['small', 2, 12 * MiB],
    ['labels', 0, 0],
    ['large', 0, 0],
  ])
})

test('an uncaught nested draw fails disposal without evicting the committed layer', () => {
  const released = []
  const grid = { id: 'grid' }
  const cache = createLayerCache(8 * MiB, (layer) => {
    released.push(layer.id)
    if (layer.id === 'a') cache.get('overlay', 8 * MiB, () => assert.fail('nested draw ran'))
  })
  cache.get('a', 4 * MiB, () => ({ id: 'a' }))
  cache.get('b', 4 * MiB, () => ({ id: 'b' }))
  assert.throws(
    () => cache.get('grid', 8 * MiB, () => grid),
    (error) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 1)
      assert.match(error.errors[0].message, /reentrant/i)
      return true
    }
  )

  assert.deepEqual(released, ['a', 'b'])
  assert.equal(cache.bytes, 8 * MiB)
  assert.equal(cache.size, 1)
  assert.equal(
    cache.get('grid', 8 * MiB, () => assert.fail('unexpected draw')),
    grid
  )
  cache.clear()
  assert.deepEqual(released, ['a', 'b', 'grid'])
  assert.equal(cache.bytes, 0)
})

test('a failing disposer does not strand the new layer or skip other cleanups', () => {
  const attempts = []
  const cache = createLayerCache(8, (id) => {
    attempts.push(id)
    if (id === 'a') throw Error('close failed')
  })
  cache.get('a', 4, () => 'a')
  cache.get('b', 4, () => 'b')
  assert.throws(() => cache.get('c', 8, () => 'c'), AggregateError)
  assert.deepEqual(attempts, ['a', 'b'])
  assert.equal(
    cache.get('c', 8, () => assert.fail('unexpected draw')),
    'c'
  )
  assert.equal(cache.bytes, 8)
  cache.clear()
  assert.deepEqual(attempts, ['a', 'b', 'c'])
})

test('invalid byte counts and oversized layers are rejected before drawing or evicting', () => {
  const invalid = [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
  for (const limit of invalid) assert.throws(() => createLayerCache(limit), RangeError)

  const cache = createLayerCache(4)
  const original = cache.get('grid', 4, () => ({}))
  for (const cost of [...invalid, 5]) {
    assert.throws(() => cache.get('grid', cost, () => assert.fail('unexpected draw')), RangeError)
  }
  assert.equal(
    cache.get('grid', 4, () => ({})),
    original
  )
  assert.equal(cache.bytes, 4)
})
