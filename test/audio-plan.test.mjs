import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileAudio } from '../dist/audio-plan.js'

const bus = { id: 'voice' }
const cue = { id: 'line', bus: 'voice', source: 'line.wav', at: 1, duration: 1 }
const scene = { buses: [bus], cues: [cue] }
const withCue = (fields) => ({ ...scene, cues: [{ ...cue, ...fields }] })

test('compiles in input order, rounding stereo frame boundaries separately', () => {
  const late = {
    ...cue,
    at: 1.00001,
    duration: 0.00003,
    trim: 1.00002,
    gain: 1.5,
    pan: -1,
    fadeIn: 0.00001,
    fadeOut: 0.00002,
    level: [
      [0, 0],
      [0.00003, 1],
    ],
  }
  const early = { ...cue, id: '1_intro.A-2', at: 0, duration: late.at, pan: 1 }
  const input = {
    buses: [
      {
        ...bus,
        gain: -3.25,
        level: [
          [0, 1],
          [2, 0],
        ],
      },
    ],
    cues: [late, early],
    level: [
      [0, 0],
      [2, 1.2],
    ],
    drive: 1.5,
    outputGain: -2,
  }
  const original = structuredClone(input)
  const plan = compileAudio(input, 2)
  assert.deepEqual(plan, {
    ...original,
    cues: [
      { ...late, take: undefined, enabled: true, start: 48000, count: 2, skip: 48001, gain: -1.75 },
      { ...early, take: undefined, enabled: true, start: 0, count: 48000, skip: 0, gain: -3.25 },
    ],
  })
  assert.deepEqual(input, original)
  assert.deepEqual(compileAudio(input, 2), plan)
})

test('decimal boundaries fit, and omitted controls leave the signal unchanged', () => {
  const input = withCue({ at: 0.1, duration: 0.2, level: [[0.2, 1]] })
  assert.deepEqual(compileAudio(input, 0.3), {
    buses: [bus],
    level: undefined,
    drive: 0,
    outputGain: 0,
    cues: [{ ...input.cues[0], take: undefined, enabled: true, start: 4800, count: 9600, skip: 0, gain: 0 }],
  })
})

test('resolves override, default take and base source without mutating either argument', () => {
  const takes = { first: 'one.wav', '2.alt-B': 'two.wav' }
  const input = {
    ...scene,
    cues: [
      { ...cue, takes, take: 'first' },
      { ...cue, id: 'default', takes, take: 'first' },
      { ...cue, id: 'constructor', takes },
    ],
  }
  const overrides = { mute: ['line'], takes: { line: '2.alt-B' } }
  const before = structuredClone([input, overrides])
  const plan = compileAudio(input, 2, overrides)
  assert.deepEqual(
    plan.cues.map((c) => [c.source, c.take, c.enabled]),
    [
      ['two.wav', '2.alt-B', false],
      ['one.wav', 'first', true],
      ['line.wav', undefined, true],
    ]
  )
  assert.deepEqual([input, overrides], before)
})

test('adjacent 30 fps cuts retain their boundary beyond 2^31 audio frames', () => {
  const cut = Math.ceil(2 ** 31 / 1600)
  const at = cut / 30
  const end = cut * 1600 + 37
  const cues = [
    { ...cue, at: at - 1 },
    { ...cue, id: 'tail', at, duration: end / 48000 - at },
  ]
  const [first, tail] = compileAudio({ buses: [bus], cues }, end / 48000).cues
  assert.equal(first.start + first.count, cut * 1600)
  assert.equal(tail.start, cut * 1600)
  assert.equal(tail.count, 37)
})

test('solo takes the union of cue, bus and shared group selections; all mutes win', () => {
  const input = {
    buses: [bus, { id: 'fx' }, { id: 'off', muted: true }],
    cues: [
      { ...cue, group: 'act.1' },
      { ...cue, id: 'hit', bus: 'fx', group: 'act.1' },
      { ...cue, id: 'reply' },
      { ...cue, id: 'tail', bus: 'fx' },
      { ...cue, id: 'quiet', muted: true },
      { ...cue, id: 'unused', bus: 'off' },
    ],
  }
  const enabled = (overrides) =>
    compileAudio(input, 2, overrides)
      .cues.filter((c) => c.enabled)
      .map((c) => c.id)
  assert.deepEqual(enabled({ solo: [] }), ['line', 'hit', 'reply', 'tail'])
  assert.deepEqual(enabled({ solo: ['act.1', 'tail', 'quiet', 'off'] }), ['line', 'hit', 'tail'])
  assert.deepEqual(enabled({ solo: ['voice', 'hit'], mute: ['act.1'] }), ['reply'])
  assert.deepEqual(enabled({ solo: ['act.1'], mute: ['voice', 'hit'] }), [])
})

test('selector namespace is unambiguous regardless of declaration order', () => {
  for (const input of [
    { ...scene, buses: [bus, bus] },
    { ...scene, cues: [cue, cue] },
    withCue({ id: bus.id }),
    withCue({ group: bus.id }),
    withCue({ group: cue.id }),
    {
      ...scene,
      cues: [
        { ...cue, group: 'later' },
        { ...cue, id: 'later' },
      ],
    },
    { ...scene, cues: [cue, { ...cue, id: 'later', group: cue.id }] },
    withCue({ bus: 'missing' }),
  ])
    assert.throws(() => compileAudio(input, 2), /duplicate|conflict|unknown bus/i)
  for (const id of ['', '.abc', '_abc', '-abc', 'a/b', 'a b', 'a:b', 1]) {
    assert.throws(() => compileAudio(withCue({ id }), 2), /id/)
    assert.throws(() => compileAudio(withCue({ group: id }), 2), /group/)
    assert.throws(() => compileAudio({ ...scene, buses: [bus, { id }] }, 2), /id/)
  }
})

test('rejects unknown selectors, missing takes and inherited names', () => {
  for (const overrides of [
    { mute: ['nope'] },
    { solo: ['voice', 'nope'] },
    { takes: { nope: 'ok' } },
    { takes: { line: 'nope' } },
    { takes: { line: 'toString' } },
  ]) {
    assert.throws(() => compileAudio(withCue({ takes: { ok: 'ok.wav' } }), 2, overrides), /unknown/i)
  }
  assert.throws(() => compileAudio(withCue({ take: 'absent' }), 2), /take/i)
  const badDefault = withCue({ takes: { ok: 'ok.wav' }, take: 'missing' })
  assert.throws(() => compileAudio(badDefault, 2, { takes: { line: 'ok' } }), /take/i)
})

test('validates even muted cues, unused takes and unused buses', () => {
  for (const fields of [
    { source: ' ' },
    { source: 5 },
    { takes: { extra: '' } },
    { takes: { 'bad name': 'a.wav' } },
    { at: -0.1 },
    { at: NaN },
    { at: 1.00001 },
    { duration: 0 },
    { duration: 0.000001 },
    { duration: Infinity },
    { trim: -1 },
    { trim: 1e20 },
    { trim: (Number.MAX_SAFE_INTEGER - 24000) / 48000 },
    { gain: NaN },
    { pan: -1.01 },
    { pan: 1.01 },
    { fadeIn: -1 },
    { fadeOut: Infinity },
    { fadeIn: 0.6, fadeOut: 0.5 },
  ]) {
    const input = withCue({ muted: true, ...fields })
    assert.throws(() => compileAudio(input, 2, { mute: ['line'] }), JSON.stringify(fields))
  }
  const buses = [bus, { id: 'unused', gain: Infinity }]
  assert.throws(() => compileAudio({ ...scene, buses }, 2), /gain/)
})

test('level points are strictly ordered, bounded by their own clock and nonnegative', () => {
  for (const level of [
    null,
    {},
    [null],
    [[0]],
    [[0, 1, 2]],
    [[-1, 1]],
    [[NaN, 1]],
    [[0, -0.1]],
    [[0, Infinity]],
    [
      [0.5, 0],
      [0.5, 1],
    ],
    [
      [1, 1],
      [0, 1],
    ],
    [[2.1, 1]],
  ]) {
    assert.throws(() => compileAudio({ ...scene, level }, 2), /level/)
    assert.throws(() => compileAudio({ ...scene, buses: [{ ...bus, level }] }, 2), /level/)
    assert.throws(() => compileAudio(withCue({ level }), 2), /level/)
  }
  assert.throws(() => compileAudio(withCue({ level: [[1.1, 1]] }), 2), /level/)
})

test('rejects invalid durations, master settings and gain overflow', () => {
  for (const duration of [0, -1, NaN, Infinity, 1e20]) {
    assert.throws(() => compileAudio({ buses: [], cues: [] }, duration), /duration/)
  }
  for (const fields of [{ drive: -1 }, { drive: Infinity }, { outputGain: NaN }]) {
    assert.throws(() => compileAudio({ ...scene, ...fields }, 2), /drive|outputGain/)
  }
  const gain = Number.MAX_VALUE
  assert.throws(() => compileAudio({ ...withCue({ gain }), buses: [{ ...bus, gain }] }, 2), /gain/)
})

test('rejects malformed JSON shapes and misspelled fields instead of silently defaulting', () => {
  for (const input of [
    null,
    [],
    {},
    { ...scene, buses: {} },
    { ...scene, cues: [null] },
    { ...scene, ouputGain: 1 },
    { ...scene, buses: [{ ...bus, mute: true }] },
    withCue({ fadein: 1 }),
    withCue({ muted: 1 }),
    withCue({ trim: null }),
    withCue({ gain: '2' }),
    withCue({ takes: [] }),
  ])
    assert.throws(() => compileAudio(input, 2))
  for (const overrides of [null, [], { mutes: [] }, { mute: 'line' }, { solo: null }, { takes: [] }]) {
    assert.throws(() => compileAudio(scene, 2, overrides), /overrides/)
  }
})
