/** [seconds, linear gain] points, local to a cue or absolute on a bus or master. */
import { validateProcess, type AudioProcess } from './audio-source.js'
export type Envelope = [number, number][]

export type AudioCue = {
  id: string
  bus: string
  source: string
  at: number
  duration: number
  trim?: number
  gain?: number
  pan?: number
  fadeIn?: number
  fadeOut?: number
  level?: Envelope
  muted?: boolean
  takes?: Record<string, string>
  take?: string
  group?: string
  process?: AudioProcess
}

export type AudioBus = {
  id: string
  gain?: number
  level?: Envelope
  muted?: boolean
}

export type AudioTimeline = {
  cues: AudioCue[]
  buses: AudioBus[]
  level?: Envelope
  drive?: number
  outputGain?: number
}

export type AudioOverrides = {
  mute?: string[]
  solo?: string[]
  takes?: Record<string, string>
}

const channelFields = ['id', 'gain', 'level', 'muted']
const cueFields = [
  ...channelFields,
  'bus',
  'source',
  'at',
  'duration',
  'trim',
  'pan',
  'fadeIn',
  'fadeOut',
  'takes',
  'take',
  'group',
  'process',
]

function object(value: object, path: string, fields?: string[]) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new Error(`${path} must be a JSON object`)
  }
  if (fields) {
    for (const key of Object.keys(value)) {
      if (!fields.includes(key)) throw new Error(`Unknown field ${path}.${key}`)
    }
  }
}

function identifier(value: string, path: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    throw new Error(`Invalid identifier at ${path}`)
  }
}

function source(value: string, path: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${path} must be a nonempty source`)
}

function finite(value: number, path: string, min = -Infinity, max = Infinity) {
  if (!Number.isFinite(value)) throw new Error(`${path} must be a finite number`)
  if (value < min) throw new Error(`${path} must be at least ${min}`)
  if (value > max) throw new Error(`${path} must be at most ${max}`)
}

function frame(seconds: number, path: string) {
  const index = Math.round(seconds * 48_000)
  if (!Number.isSafeInteger(index)) throw new Error(`${path} exceeds the safe frame range`)
  return index
}

function envelope(level: Envelope | undefined, duration: number, path: string) {
  if (level === undefined) return
  if (!Array.isArray(level)) throw new Error(`${path} must be an array`)
  let previous = -1
  for (const [i, point] of level.entries()) {
    const at = `${path}[${i}]`
    if (!Array.isArray(point) || point.length !== 2) throw new Error(`${at} must be [seconds, gain]`)
    const [time, gain] = point
    finite(time, `${at}[0]`, 0, duration)
    finite(gain, `${at}[1]`, 0)
    if (time <= previous) throw new Error(`${path} times must be strictly increasing`)
    previous = time
  }
}

function channel(value: AudioBus, duration: number, path: string) {
  identifier(value.id, `${path}.id`)
  if (value.gain !== undefined) finite(value.gain, `${path}.gain`)
  if (value.muted !== undefined && typeof value.muted !== 'boolean') {
    throw new Error(`${path}.muted must be boolean`)
  }
  envelope(value.level, duration, `${path}.level`)
}

function checkTake(cue: AudioCue, name: string, path: string) {
  identifier(name, path)
  if (!cue.takes || !Object.hasOwn(cue.takes, name)) {
    throw new Error(`Unknown take ${name} for cue ${cue.id} at ${path}`)
  }
}

function validateCue(cue: AudioCue, duration: number, path: string) {
  object(cue, path, cueFields)
  if (cue.process !== undefined) validateProcess(cue.process)
  const { at, trim = 0, pan = 0, fadeIn = 0, fadeOut = 0 } = cue
  finite(at, `${path}.at`, 0, duration)
  finite(cue.duration, `${path}.duration`, 0, duration)
  finite(trim, `${path}.trim`, 0)
  finite(pan, `${path}.pan`, -1, 1)
  finite(fadeIn, `${path}.fadeIn`, 0, cue.duration)
  finite(fadeOut, `${path}.fadeOut`, 0, cue.duration)
  // Allow roundoff in sums of decimal seconds (e.g. 0.1 + 0.2).
  if (cue.duration === 0 || at + cue.duration - duration > Number.EPSILON * duration) {
    throw new Error(`${path} must have positive duration and fit inside the timeline`)
  }
  if (fadeIn + fadeOut - cue.duration > Number.EPSILON * cue.duration) {
    throw new Error(`${path}.fadeIn and fadeOut exceed cue duration`)
  }
  channel(cue, cue.duration, path)
  source(cue.source, `${path}.source`)
  if (cue.takes !== undefined) {
    object(cue.takes, `${path}.takes`)
    for (const [name, file] of Object.entries(cue.takes)) {
      identifier(name, `${path}.takes key`)
      source(file, `${path}.takes.${name}`)
    }
  }
  if (cue.take !== undefined) checkTake(cue, cue.take, `${path}.take`)
}

/** Compile seconds to 48 kHz stereo frames. Bus and cue gains add in dB. */
export function compileAudio(timeline: AudioTimeline, duration: number, overrides: AudioOverrides = {}) {
  finite(duration, 'duration', 0)
  const totalFrames = frame(duration, 'duration')
  if (totalFrames === 0) throw new Error('duration must span at least one frame')
  object(timeline, 'timeline', ['buses', 'cues', 'level', 'drive', 'outputGain'])
  const { buses, cues, level, drive = 0, outputGain = 0 } = timeline
  if (!Array.isArray(buses)) throw new Error('buses must be an array')
  if (!Array.isArray(cues)) throw new Error('cues must be an array')
  finite(drive, 'drive', 0)
  finite(outputGain, 'outputGain')
  envelope(level, duration, 'level')

  // All selectors share a namespace. Only a group may be declared more than once.
  const busById = new Map<string, AudioBus>()
  const cueById = new Map<string, AudioCue>()
  const groups = new Set<string>()
  const known = (id: string) => busById.has(id) || cueById.has(id) || groups.has(id)
  for (const [i, bus] of buses.entries()) {
    const path = `buses[${i}]`
    object(bus, path, channelFields)
    channel(bus, duration, path)
    if (busById.has(bus.id)) throw new Error(`Duplicate bus id ${bus.id}`)
    busById.set(bus.id, bus)
  }
  for (const [i, cue] of cues.entries()) {
    validateCue(cue, duration, `cues[${i}]`)
    if (known(cue.id)) throw new Error(`Duplicate selector for cue id ${cue.id}`)
    cueById.set(cue.id, cue)
    if (cue.group !== undefined) {
      identifier(cue.group, `cues[${i}].group`)
      if (cueById.has(cue.group) || busById.has(cue.group)) {
        throw new Error(`Group ${cue.group} conflicts with a cue or bus`)
      }
      groups.add(cue.group)
    }
  }

  object(overrides, 'overrides', ['mute', 'solo', 'takes'])
  function selectors(ids: string[] = [], path: string) {
    if (!Array.isArray(ids)) throw new Error(`${path} must be an array`)
    for (const id of ids) {
      if (!known(id)) throw new Error(`Unknown selector in ${path}: ${id}`)
    }
    return new Set(ids)
  }
  const mute = selectors(overrides.mute, 'overrides.mute')
  const solo = selectors(overrides.solo, 'overrides.solo')
  const { takes = {} } = overrides
  object(takes, 'overrides.takes')
  const choices = new Map(Object.entries(takes))
  for (const [id, name] of choices) {
    const cue = cueById.get(id)
    if (!cue) throw new Error(`Unknown cue ${id} in overrides.takes`)
    checkTake(cue, name, `overrides.takes.${id}`)
  }

  const planned = cues.map((cue) => {
    const bus = busById.get(cue.bus)
    if (!bus) throw new Error(`Unknown bus ${cue.bus} for cue ${cue.id}`)
    const matches = (ids: Set<string>) =>
      ids.has(cue.id) || ids.has(cue.bus) || (cue.group !== undefined && ids.has(cue.group))
    const enabled = !bus.muted && !cue.muted && !matches(mute) && (solo.size === 0 || matches(solo))
    const take = choices.get(cue.id) ?? cue.take
    const source = take === undefined ? cue.source : cue.takes![take]!
    const start = frame(cue.at, cue.id)
    // Round the endpoints, not the length, so adjacent cues share a frame boundary.
    const end = frame(cue.at + cue.duration, cue.id)
    const count = end - start
    if (count <= 0) throw new Error(`Cue ${cue.id} duration must span at least one frame`)
    if (end > totalFrames) throw new Error(`Cue ${cue.id} exceeds timeline duration`)
    const skip = frame(cue.trim ?? 0, `${cue.id}.trim`)
    if (!Number.isSafeInteger(skip + count)) throw new Error(`${cue.id}.trim exceeds the safe frame range`)
    const gain = (bus.gain ?? 0) + (cue.gain ?? 0)
    finite(gain, `${cue.id} combined gain`)
    return { ...cue, source, take, enabled, start, count, skip, gain }
  })
  return { buses, cues: planned, level, drive, outputGain }
}
