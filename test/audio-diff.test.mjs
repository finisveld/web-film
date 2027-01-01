import assert from 'node:assert/strict'
import test from 'node:test'
import { diffAudio } from '../dist/audio-diff.js'

const cue = (id, start, end, extra = {}) => ({
  id,
  start,
  end,
  bus: 'fx',
  key: 'v1',
  enabled: true,
  ...extra,
})
const snapshot = (cues = [], frames = 100, masterKey = 'main') => ({ frames, masterKey, cues })
const clean = { added: [], removed: [], changed: [], masterChanged: false, ranges: [] }

test('adds, removes and moves by id, merging adjacent and overlapping extents without mutating inputs', () => {
  const before = snapshot([cue('z', 0, 5), cue('move', 5, 12), cue('b', 9, 16)])
  const after = snapshot([cue('y', 90, 100), cue('move', 80, 91), cue('a', 50, 51)])
  const original = structuredClone([before, after])
  assert.deepEqual(diffAudio(before, after), {
    ...clean,
    added: ['a', 'y'],
    removed: ['b', 'z'],
    changed: ['move'],
    ranges: [
      { start: 0, end: 16 },
      { start: 50, end: 51 },
      { start: 80, end: 100 },
    ],
  })
  assert.deepEqual([before, after], original)
  assert.deepEqual(diffAudio(before, original[0]), clean)
})

test('bus, fingerprint and either endpoint independently invalidate a cue', () => {
  const original = cue('a', 10, 20)
  for (const patch of [{ bus: 'music' }, { key: 'v2' }, { start: 11 }, { end: 19 }]) {
    assert.deepEqual(diffAudio(snapshot([original]), snapshot([{ ...original, ...patch }])), {
      ...clean,
      changed: ['a'],
      ranges: [{ start: 10, end: 20 }],
    })
  }
})

test('disabled edits are listed; toggles dirty only the audible side', () => {
  const off = { enabled: false }
  const before = snapshot([cue('z', 1, 5, off), cue('b', 10, 15, off), cue('a', 20, 25)])
  const after = snapshot([cue('z', 6, 8, off), cue('c', 50, 60, off), cue('a', 30, 35, off)])
  const delta = {
    ...clean,
    added: ['c'],
    removed: ['b'],
    changed: ['a', 'z'],
    ranges: [{ start: 20, end: 25 }],
  }
  assert.deepEqual(diffAudio(before, after), delta)
  assert.deepEqual(diffAudio(after, before), { ...delta, added: ['b'], removed: ['c'] })
  assert.deepEqual(diffAudio(snapshot([cue('x', 0, 1)]), snapshot([cue('x', 0, 1, off)])).changed, ['x'])
})

test('only reversed pairs of common enabled overlapping cues count as order changes', () => {
  const a = cue('a', 0, 10),
    b = cue('b', 8, 16),
    c = cue('c', 16, 20)
  const muted = cue('m', 0, 100, { enabled: false })
  const before = snapshot([a, b, c, muted])
  assert.deepEqual(diffAudio(before, snapshot([muted, c, a, b])), clean)
  assert.deepEqual(diffAudio(before, snapshot([muted, c, b, a])), {
    ...clean,
    changed: ['a', 'b'],
    ranges: [{ start: 0, end: 16 }],
  })
  assert.deepEqual(diffAudio(before, snapshot([cue('new', 2, 9), a, b, c, muted])), {
    ...clean,
    added: ['new'],
    ranges: [{ start: 2, end: 9 }],
  })
})

test('reordering a moved cue invalidates both its former and new overlap', () => {
  const left = cue('left', 0, 3)
  const right = cue('right', 5, 8)
  const tied = cue('tied', 5, 8)
  const before = snapshot([left, right, cue('move', 1, 3), tied])
  const after = snapshot([cue('move', 5, 6), left, right, tied])
  // The tied cue keeps its order. Its equal extent must not mask the change to right.
  for (const [from, to] of [
    [before, after],
    [after, before],
  ]) {
    assert.deepEqual(diffAudio(from, to), {
      ...clean,
      changed: ['left', 'move', 'right'],
      ranges: [
        { start: 0, end: 3 },
        { start: 5, end: 8 },
      ],
    })
  }
})

test('length changes dirty just the tail; a new master dirties the union', () => {
  const short = snapshot([], 48_000),
    long = snapshot([], 96_000)
  for (const [a, b] of [
    [short, long],
    [long, short],
  ]) {
    assert.deepEqual(diffAudio(a, b), { ...clean, ranges: [{ start: 48_000, end: 96_000 }] })
    assert.deepEqual(diffAudio(a, { ...b, masterKey: 'other' }), {
      ...clean,
      masterChanged: true,
      ranges: [{ start: 0, end: 96_000 }],
    })
  }
  assert.deepEqual(diffAudio(snapshot([], 0), snapshot([], 0, 'other')), { ...clean, masterChanged: true })
})

test('rejects malformed snapshots and cues on either side, including disabled cues', () => {
  const a = cue('a', 0, 100)
  const patches = [
    { id: '' },
    { bus: null },
    { key: 1 },
    { enabled: 0 },
    { start: -1 },
    { start: 0.5 },
    { end: NaN },
    { end: 0 },
    { start: 4, end: 3 },
    { enabled: false, end: 101 },
  ]
  for (const bad of [
    null,
    snapshot(null),
    snapshot([null]),
    snapshot([a, { ...a, enabled: false }]),
    snapshot([], -1),
    snapshot([], 1.5),
    snapshot([], 2 ** 53),
    snapshot([], 100, ''),
    ...patches.map((patch) => snapshot([{ ...a, ...patch }])),
  ]) {
    assert.throws(() => diffAudio(bad, snapshot()))
    assert.throws(() => diffAudio(snapshot(), bad))
  }
})
