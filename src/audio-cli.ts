import { readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { inspectAudio, mixAudio, writeAudioOutput, audioProtection } from './audio.js'
import { proofAudio, selectedAudio } from './audio-proof.js'
import { diffAudio } from './audio-diff.js'
import type { Film } from './plan.js'
import { select } from './plan.js'
import { protectOutput } from './render.js'
import type { Options } from './profile.js'

type Flags = {
  output?: string
  mute?: string[]
  solo?: string[]
  take?: string[]
  against?: string
  shot?: string
  from?: number
  to?: number
  handles?: number
  incremental?: boolean
  variant?: string
}

export async function audioCommand(film: Film, args: string[], v: Flags, opts: Options) {
  const [op, target] = args
  if (
    !op ||
    args.length > 2 ||
    !['list', 'inspect', 'diff', 'solo', 'mute', 'mix', 'proof', 'ab'].includes(op)
  )
    throw Error('Expected audio list, inspect, solo, mute, mix, proof, ab or diff')
  if (target && !['inspect', 'solo', 'mute', 'proof', 'ab'].includes(op))
    throw Error('Unexpected audio target')
  if (v.against && op !== 'diff') throw Error('Use --against with audio diff')
  if (['inspect', 'mute', 'solo'].includes(op) && !target) throw Error('Expected a cue, group or bus id')
  const takes: Record<string, string> = Object.create(null)
  for (const pair of v.take ?? []) {
    const [cue, name, ...extra] = pair.split('=')
    if (!cue || !name || extra.length || Object.hasOwn(takes, cue))
      throw Error('Expected one --take cue=name per cue')
    takes[cue] = name
  }
  const mute = [...(v.mute ?? [])],
    solo = [...(v.solo ?? [])]
  if (op === 'solo') solo.push(target!)
  if (op === 'mute') mute.push(target!)
  const overrides = { takes, solo, mute }
  const { shot, from, to, handles, incremental } = v
  const selection = { shot, from, to, handles }
  const dir = resolve(opts.dir ?? '.')
  const label = [film.name ?? 'film', v.variant, op, target ?? shot]
    .filter(Boolean)
    .join('-')
    .replace(/[^a-z0-9._-]/gi, '_')
  const output = (ext: string) => v.output ?? join('.web-film', 'audio', label + ext)
  if (op === 'proof' || op === 'ab') {
    return proofAudio(
      film,
      {
        ...overrides,
        ...selection,
        target,
        incremental,
        compare: op === 'ab',
        output: output(op === 'ab' ? '.html' : '.mp4'),
      },
      opts
    )
  }
  if (op === 'mix' || op === 'solo' || op === 'mute') {
    const range = select(film, selection)
    return mixAudio(
      film,
      { ...overrides, from: range.start, to: range.end, incremental, output: output('.wav') },
      opts
    )
  }
  if (Object.values(selection).some((x) => x !== undefined))
    throw Error('Frame ranges require a mix or proof')
  const plan = inspectAudio(film, overrides, opts)
  if (op === 'inspect') {
    if (v.output) throw Error('Use audio list to save a snapshot')
    return { rate: plan.rate, cues: selectedAudio(plan, target!) }
  }
  if (op === 'diff') {
    if (v.output) throw Error('Use audio list to save a snapshot')
    const previous = v.against ? JSON.parse(readFileSync(v.against, 'utf8')) : inspectAudio(film, {}, opts)
    return diffAudio(previous.snapshot ?? previous, plan.snapshot)
  }
  if (v.output) {
    const path = resolve(v.output)
    if (!/\.json$/i.test(path)) throw Error('Expected a JSON snapshot')
    protectOutput(path, audioProtection(film, dir))
    writeAudioOutput(path, Buffer.from(JSON.stringify(plan.snapshot, null, 2) + '\n'))
  }
  return plan
}
