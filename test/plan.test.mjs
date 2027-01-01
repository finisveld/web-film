import test from 'node:test'
import assert from 'node:assert/strict'
import { frameAt, plan, select } from '../dist/index.js'
import config from '../examples/clock/web-film.config.mjs'

const film = config({ quality: 'preview' })

test('the first timestamp is inside a half-open interval, including rounding ties', () => {
  for (const fps of [24, 25, 30, 60, 120]) {
    for (let n = 1; n < 100000; n += 127) {
      const time = (n * 1000) / fps
      assert.equal(frameAt(time, fps), n)
      assert.equal(frameAt(time + 0.0001, fps), n + 1)
      assert.equal(frameAt(time - 0.0001, fps), n)
    }
  }
  assert.throws(() => frameAt(-1, 30))
})

test('only complete blocks inside one static interval can share a source', () => {
  const p = plan(film)
  assert.equal(p.outputFrames, 270)
  assert.equal(p.uniqueFrames, 150)
  assert.equal(p.repeatedFrames, 120)
  assert.deepEqual(
    p.blocks.map((b) => b.source),
    [0, 0, 0, 180, 240]
  )
  assert.equal(plan(film, { shot: 'tick' }).repeatedFrames, 0)
  assert.equal(plan(film, { from: 1, to: 177 }).repeatedFrames, 0)
  assert.equal(plan(film, {}, 2, true).uniqueFrames, 270)
  assert.equal(plan({ ...film, holds: undefined }).uniqueFrames, 270)
  const split = {
    ...film,
    holds: [
      { start: 0, end: 110 },
      { start: 110, end: 179 },
    ],
  }
  assert.equal(plan(split).uniqueFrames, 270)
  const cuts = {
    ...film,
    shots: [
      { id: 'one', start: 0, end: 60 },
      { id: 'two', start: 60, end: 270 },
    ],
  }
  assert.deepEqual(
    plan(cuts).blocks.map((b) => b.source),
    [0, 60, 60, 180, 240]
  )
})

test('range selection keeps absolute frame numbers and bounded handles', () => {
  assert.deepEqual(select(film, { shot: 'tick', from: 5, to: 15, handles: 10 }), { start: 175, end: 205 })
  assert.deepEqual(select(film, { shot: 'midnight', handles: 40 }), { start: 200, end: 270 })
  assert.throws(() => plan(film, { shot: 'unknown' }))
  assert.throws(() => plan(film, { from: 5, to: 5 }))
  assert.throws(() => plan(film, { shot: 'tick', from: 60 }))
})

test('invalid clocks, holds and shot identities fail before capture', () => {
  for (const bad of [
    { frameCount: 0 },
    { fps: 0 },
    { height: 319 },
    { width: 300 },
    { holds: [{ start: 2, end: 2 }] },
    { holds: [{ start: 0, end: 271 }] },
    {
      holds: [
        { start: 0, end: 7 },
        { start: 6, end: 9 },
      ],
    },
    {
      shots: [
        { id: 'x', start: 0, end: 1 },
        { id: 'x', start: 2, end: 3 },
      ],
    },
  ])
    assert.throws(() => plan({ ...film, ...bad }))
})

test('arbitrary durations and clip boundaries preserve the full edit', () => {
  for (let length = 1; length < 800; length += 7) {
    const start = length % 59
    const f = { ...film, shots: [], frameCount: start + length, holds: [{ start, end: start + length }] }
    const p = plan(f, { from: start })
    assert.equal(p.uniqueFrames + p.repeatedFrames, length)
    assert.equal(p.blocks.at(-1).end, start + length)
    for (const b of p.blocks) {
      assert.ok(b.source >= start && b.source <= b.start)
      if (b.start !== b.source) assert.equal(b.end - b.start, 60)
    }
  }
})
import { validateBatch } from '../dist/contract.js'

test('batch input rejects unknown fields and ambiguous outputs before publishing', () => {
  const base = { output: 'test.mp4', shot: 'tick' }
  assert.deepEqual(validateBatch(film, [base]), [base])
  assert.throws(() => validateBatch(film, [base, { output: 'other.mp4', shots: 'typo' }]), /Unknown field/)
  assert.throws(() => validateBatch(film, [base, { ...base, output: './test.mp4' }]), /Duplicate output/)
  assert.throws(() => validateBatch(film, [{ ...base, check: 'true' }]), /Invalid check/)
  assert.throws(() => validateBatch(film, [{ ...base, output: 'many.png' }]), /single PNG/)
})
