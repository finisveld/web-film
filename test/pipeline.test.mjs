import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { pipeline } from '../dist/pipeline.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

test('paints ahead, sends in input order and refills only when a write completes', async () => {
  const input = [7, 2, 7, 4]
  const pulled = [],
    painted = [],
    sent = []
  function* frames() {
    for (const frame of input) {
      pulled.push(frame)
      yield frame
    }
  }
  const firstPaint = deferred(),
    firstWrite = deferred(),
    secondWrite = deferred()
  const { signal } = new AbortController()
  const done = pipeline(
    frames(),
    2,
    async (frame) => {
      painted.push(frame)
      if (painted.length === 1) await firstPaint.promise
      return Uint8Array.of(frame)
    },
    async ([frame]) => {
      sent.push(frame)
      if (sent.length === 1) await firstWrite.promise
      if (sent.length === 2) await secondWrite.promise
    },
    signal
  )

  await tick()
  assert.deepEqual(painted, [7, 2])
  assert.deepEqual(pulled, painted)
  assert.deepEqual(sent, [])
  firstPaint.resolve()
  await tick()
  assert.deepEqual(sent, [7])
  assert.deepEqual(pulled, [7, 2])
  firstWrite.resolve()
  await tick()
  assert.deepEqual(sent, [7, 2])
  assert.deepEqual(painted, [7, 2, 7])
  assert.deepEqual(pulled, painted)
  secondWrite.resolve()
  await done
  assert.deepEqual(sent, input)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('concurrency 1 never repaints a shared buffer before send releases it', async () => {
  const pixels = new Uint8Array(1)
  const events = []
  await pipeline(
    [3, 5],
    1,
    async (frame) => {
      events.push(`paint ${frame}`)
      await tick()
      pixels[0] = frame
      return pixels
    },
    async (bytes) => {
      assert.equal(bytes, pixels)
      events.push(`send ${bytes[0]}`)
      await tick()
      events.push(`release ${bytes[0]}`)
    }
  )
  assert.deepEqual(events, ['paint 3', 'send 3', 'release 3', 'paint 5', 'send 5', 'release 5'])
})

test('handles empty input and rejects invalid bounds', async () => {
  await pipeline([], 2, assert.fail, assert.fail)
  for (const limit of [0, -1, 1.5, NaN, Infinity])
    await assert.rejects(pipeline([1], limit, assert.fail, assert.fail), RangeError)
})

test('pre-abort does not touch the iterable', async () => {
  const controller = new AbortController()
  controller.abort()
  const frames = { [Symbol.iterator]: assert.fail }
  await assert.rejects(
    pipeline(frames, 1, assert.fail, assert.fail, controller.signal),
    (error) => error === controller.signal.reason
  )
})

for (const stage of ['paint', 'send']) {
  test(`abort during ${stage} closes the iterator without waiting for the callback`, async () => {
    const controller = new AbortController()
    const gate = deferred()
    const painted = [],
      sent = []
    let closed = false
    function* frames() {
      try {
        yield* [1, 2, 3]
      } finally {
        closed = true
      }
    }
    const done = pipeline(
      frames(),
      2,
      async (frame) => {
        painted.push(frame)
        if (stage === 'paint' && frame === 1) await gate.promise
        return Uint8Array.of(frame)
      },
      async ([frame]) => {
        sent.push(frame)
        if (stage === 'send') await gate.promise
      },
      controller.signal
    )
    await tick()
    const reason = new Error('cancelled')
    controller.abort(reason)
    await assert.rejects(done, (error) => error === reason)
    assert.ok(closed)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    gate.resolve()
    await tick()
    assert.deepEqual(painted, [1, 2])
    assert.deepEqual(sent, stage === 'send' ? [1] : [])
  })
}

test('a synchronous paint throw stops input immediately', async () => {
  const reason = new Error('cannot start painting')
  const painted = []
  function paint(frame) {
    painted.push(frame)
    throw reason
  }
  await assert.rejects(pipeline([1, 2], 2, paint, assert.fail), (error) => error === reason)
  assert.deepEqual(painted, [1])
})

test('a later paint failure interrupts a stalled first frame during drain', async () => {
  const first = deferred()
  const reason = new Error('paint failed')
  const sent = []
  const done = pipeline(
    [1, 2],
    3,
    async (frame) => {
      if (frame === 1) return first.promise
      throw reason
    },
    async (bytes) => {
      sent.push(bytes)
    }
  )
  await assert.rejects(done, (error) => error === reason)
  first.reject(new Error('late paint failure'))
  await tick()
  assert.deepEqual(sent, [])
})

test('send failure stops queued writes and observes late paint rejections', async () => {
  const third = deferred()
  const reason = new Error('write failed')
  const painted = [],
    sent = []
  const { signal } = new AbortController()
  const done = pipeline(
    [1, 2, 3, 4],
    3,
    async (frame) => {
      painted.push(frame)
      return frame === 3 ? third.promise : Uint8Array.of(frame)
    },
    async ([frame]) => {
      sent.push(frame)
      throw reason
    },
    signal
  )
  await assert.rejects(done, (error) => error === reason)
  third.reject(new Error('late paint failure'))
  await tick()
  assert.deepEqual(painted, [1, 2, 3])
  assert.deepEqual(sent, [1])
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('synchronous iterator failure prevents outstanding paints from writing', async () => {
  const reason = new Error('input failed')
  function* frames() {
    yield 1
    throw reason
  }
  const sent = []
  const done = pipeline(
    frames(),
    2,
    async (frame) => Uint8Array.of(frame),
    async (bytes) => {
      sent.push(bytes)
    }
  )
  await assert.rejects(done, (error) => error === reason)
  await tick()
  assert.deepEqual(sent, [])
})
