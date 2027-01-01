import assert from 'node:assert/strict'
import test from 'node:test'
import { spliceStory } from '../dist/story.js'

const film = (holds) => ({
  entry: 'entry.html',
  width: 2,
  height: 2,
  fps: 1,
  frameCount: 4,
  inputs: [],
  shots: [
    { id: 'prefix', start: 0, end: 2 },
    { id: 'suffix', start: 2, end: 4 },
  ],
  ...(holds === undefined ? {} : { holds }),
})

const splice = (story, reference) => spliceStory(story, reference, 'suffix')

test('spliceStory treats omitted and prefix-only holds as equal', () => {
  const prefix = film([{ start: 0, end: 2 }])
  assert.doesNotThrow(() => splice(film(), prefix))
  assert.doesNotThrow(() => splice(prefix, film()))
  assert.doesNotThrow(() => splice(film([]), film()))
})

test('spliceStory rejects differing suffix holds', () => {
  assert.throws(
    () => splice(film(), film([{ start: 2, end: 3 }])),
    /Reader splice changed shot timing or holds/
  )
})
