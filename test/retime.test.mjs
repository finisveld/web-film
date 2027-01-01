import assert from 'node:assert/strict'
import test from 'node:test'
import { defineTimeline, plan, sampleAt } from '../dist/index.js'

const fps = 10
const intro = { id: 'intro', entry: 'intro.js', duration: { ticks: 4, rate: 3 } }
const main = {
  id: 'main',
  entry: 'main.js',
  duration: 11,
  stills: [
    { start: 0, end: 0.5 },
    { start: 1, end: 10.5 },
  ],
}
const film = {
  entry: 'film.js',
  width: 16,
  height: 16,
  ...defineTimeline([{ scene: intro }, { scene: main, trim: 0.25, rate: 1.5 }], fps),
}

// In 60ths of a second, 60 * (1/4 + (f/10 - 4/3) * 3/2) = 9f - 105.
const sourceTicks = (f) => 9 * f - 105
const firstFrame = (ticks) => Number((BigInt(ticks - sourceTicks(0)) + 8n) / 9n)
const cut = firstFrame(15)
const end = firstFrame(11 * 60)
const still = { start: firstFrame(60), end: firstFrame(630) }

test('the fractional cut preserves source phase and clips retimed stills at the trim', () => {
  assert.deepEqual(
    film.shots.map((s) => [s.start, s.end]),
    [
      [0, cut],
      [cut, end],
    ]
  )
  assert.equal(film.frameCount, end)
  assert.deepEqual(film.holds, [{ start: cut, end: firstFrame(30) }, still])
  for (let f = cut; f < end; f++) {
    const { localFrame, localTime } = sampleAt(film.shots[1], f, fps)
    assert.equal(localFrame, f - cut)
    assert.equal(localTime.ticks * 60, sourceTicks(f) * localTime.rate, `frame ${f}`)
  }
})

test('split captures keep the shot grid and hold origin but reuse only complete local blocks', () => {
  const grid = (i) => cut + i * fps
  const split = grid(3) + 3
  const block = (start, end, id = 'main') => ({ start, end, source: start, shots: [id] })
  const held = (i, source = 1) => ({
    ...block(grid(i), grid(i + 1)),
    source: grid(source),
    hold: [still.start - cut, still.end - cut],
    ...(i === 1 ? {} : { origin: grid(1) }),
  })
  const head = [block(0, fps, 'intro'), block(fps, cut, 'intro'), block(cut, grid(1)), held(1), held(2)]
  const tail = [block(grid(6), grid(7)), block(grid(7), end)]

  function check(selection, blocks, repeats) {
    const start = blocks[0].start
    const end = blocks.at(-1).end
    const repeatedFrames = repeats * fps
    assert.deepEqual(plan(film, selection, 1), {
      start,
      end,
      blocks,
      blockFrames: fps,
      outputFrames: end - start,
      uniqueFrames: end - start - repeatedFrames,
      repeatedFrames,
    })
  }
  check({}, [...head, held(3), held(4), held(5), ...tail], 4)
  check({ to: split }, [...head, block(grid(3), split)], 1)
  check({ shot: 'main', from: split - cut }, [block(split, grid(4)), held(4, 4), held(5, 4), ...tail], 1)
})
