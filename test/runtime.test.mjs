import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clip,
  createPlayer,
  defineTimeline,
  defineScene,
  frameCeil,
  sampleAt,
  shotAt,
  time,
} from '../dist/runtime.js'
import { plan } from '../dist/index.js'
const a = defineScene({ id: 'intro', entry: 'intro.js', duration: 16.61 })
const b = defineScene({ id: 'text', entry: 'text.js', duration: 10, stills: [{ start: 1, end: 3 }] })
test('fractional edit boundaries carry the source phase through trims and speed changes', () => {
  const t = defineTimeline([clip(a), clip(b), clip(b, { id: 'fast', trim: 1, rate: 2 })])
  assert.equal(t.shots[0].end, 499)
  assert.deepEqual(sampleAt(t.shots[1], 499, 30).localTime, { ticks: 7, rate: 300 })
  assert.deepEqual(sampleAt(t.shots[2], 799, 30).localTime, { ticks: 157, rate: 150 })
  assert.deepEqual(t.holds, [
    { start: 529, end: 589 },
    { start: 799, end: 829 },
  ])
  assert.equal(shotAt(t.shots, 498).id, 'intro')
  assert.equal(shotAt(t.shots, 499).id, 'text')
  assert.equal(shotAt(t.shots, t.frameCount), undefined)
  assert.deepEqual(time(1e-3), { ticks: 1, rate: 1000 })
  assert.equal(frameCeil(time(-0.07), 30), -2)
  assert.throws(() => defineTimeline([clip(b), clip(b)]))
  assert.throws(() => defineTimeline([clip(b, { trim: 1, rate: 2, duration: 5 })]))
})
test('every project shot uses the master partition and partial ranges preserve interior blocks', () => {
  const f = { entry: 'a', width: 160, height: 90, ...defineTimeline([clip(a), clip(b)]) }
  assert.deepEqual(
    f.shots.flatMap((s) => plan(f, { shot: s.id }).blocks),
    plan(f).blocks
  )
  const partial = plan(f, { from: 7, to: 589 })
  assert.equal(partial.blocks[0].start, 7)
  assert.equal(partial.blocks.at(-1).end, 589)
  assert.deepEqual(
    partial.blocks.slice(1, -1),
    plan(f).blocks.filter((b) => b.start > 7 && b.end < 589)
  )
})
test('a failed mount is disposed and a second seek starts from a clean scene', async () => {
  let attempts = 0,
    disposed = 0
  const player = createPlayer(
    defineTimeline([clip(a)]),
    { canvas: null, width: 160, height: 90 },
    async () => ({
      mount: () => ({
        ready() {
          if (++attempts === 1) throw Error('retry')
        },
        sample() {},
        dispose() {
          disposed++
        },
      }),
    })
  )
  await assert.rejects(player.seekFrame(0), /retry/)
  assert.equal(disposed, 1)
  await player.seekFrame(0)
  await player.close()
  assert.equal(attempts, 2)
  assert.equal(disposed, 2)
})
test('ready is awaited once per mount, including a repeated sample and reverse seek', async () => {
  const t = defineTimeline([clip(a), clip(b)])
  const calls = []
  const player = createPlayer(t, { canvas: null, width: 160, height: 90 }, async (s) => ({
    mount() {
      return {
        async ready() {
          calls.push(s.id)
        },
        sample({ localFrame }) {
          calls.push(localFrame)
        },
        dispose() {
          calls.push('dispose')
        },
      }
    },
  }))
  for (const frame of [3, 3, 499, 2]) await player.seekFrame(frame)
  await player.close()
  assert.deepEqual(calls, ['intro', 3, 3, 'dispose', 'text', 0, 'dispose', 'intro', 2, 'dispose'])
  await assert.rejects(player.seekFrame(1))
})
