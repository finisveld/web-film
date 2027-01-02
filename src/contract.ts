import { resolve } from 'node:path'
import { openSession } from './render.js'
import type { Job } from './render.js'
import { integer, select, type Film } from './plan.js'
import type { Options } from './profile.js'
import { analyze } from './report.js'

const offset = { type: 'integer', minimum: 0 }
export const contract = {
  schemaVersion: 1,
  frameClock:
    'Zero-based integer samples. Ranges are [from,to). Offsets are relative to --shot. Reports use absolute frames.',
  paths:
    'Config inputs are relative to the config directory. Output paths are relative to the current directory.',
  commands: {
    init: 'Create a project pinned to the installed version, or use --package for a local archive',
    status: 'Compact plan with changed shots, causes, work estimate and cache totals',
    warm: 'Prepare complete master blocks for one shot or a bounded --changed queue, without writing a movie or changing proof history',
    plan: 'Add --changes to include block decisions, input changes and estimates',
    frame: 'Select one frame with --frame or --at seconds and write a PNG',
    frames: 'Use --frames 0,5,10 to extract exact poses into an output folder',
    proof: 'Use a shot ID or --changed to write before, after and difference strips with motion',
    render: 'Write a silent MP4 from a shot or an exact frame range',
    verify: 'Compare every decoded frame with a fresh dense reference. Read comparison.first on failure',
    batch: 'Pass an array of jobs to --jobs. Results preserve input order',
    audio:
      'list, inspect, solo, mute, mix, proof, ab, diff. Select a cue, group or bus. Overrides --mute, --solo and --take cue=name apply only to this audition. Handles use picture frames.',
    master: 'Finish and validate a complete local candidate from the project recipe',
    cache: 'stats, explain, pin, unpin, verify, prune, configure, recover',
    dev: 'Open local Studio from the named studio factory. Use --capture for the default export, or [shot] --from <frame> to select the start.',
  },
  batch: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'array',
    minItems: 1,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['output'],
      properties: {
        output: { type: 'string', minLength: 1 },
        shot: { type: 'string', minLength: 1 },
        from: offset,
        to: { type: 'integer', minimum: 1 },
        handles: offset,
        dense: { type: 'boolean' },
        incremental: { type: 'boolean' },
        check: { type: 'boolean' },
      },
    },
  },
  failures:
    'Nonzero exit. A JSON diagnostic is written to stderr. A failed decoded comparison reports the first differing absolute frames and retains the reference video.',
  verification:
    'A cache hit checks bytes. Only comparison.exact or a decoded manifest records a pixel comparison. Neither is editorial approval.',
} as const

/** Reject the entire batch before a misspelled selection can launch a full export. */
export function validateBatch(film: Film, input: unknown): Job[] {
  if (!Array.isArray(input) || !input.length) throw Error('Expected a nonempty array of jobs')
  const paths = new Set<string>()
  const allowed = contract.batch.items.properties
  for (const [i, job] of input.entries()) {
    function fail(message: string): never {
      throw Error('Batch job ' + (i + 1) + '. ' + message)
    }
    if (
      !job ||
      typeof job !== 'object' ||
      Array.isArray(job) ||
      typeof job.output !== 'string' ||
      !job.output.trim()
    )
      fail('Expected a job with an output path')
    for (const key of Object.keys(job)) {
      if (!Object.hasOwn(allowed, key)) fail('Unknown field ' + key)
      const { type } = allowed[key as keyof typeof allowed]
      const value = job[key]
      if (type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== type) fail('Invalid ' + key)
    }
    const { start, end } = select(film, job)
    const output = resolve(job.output)
    if (!/\.mp4$/i.test(output) && (!/\.png$/i.test(output) || end - start !== 1))
      fail('Expected MP4 or a single PNG frame')
    if (job.dense && (job.check || job.incremental)) fail('Incompatible dense job')
    const path = process.platform === 'win32' ? output.toLowerCase() : output
    if (paths.has(path)) fail('Duplicate output path')
    paths.add(path)
  }
  return input
}

export function summarize(plan: ReturnType<typeof analyze>, limit = 12) {
  integer(limit, 'status limit', 1, 10000)
  const { blocks, shots, ...data } = plan
  const changed = shots.filter((s) => s.changed),
    missing = shots.filter((s) => !s.changed && s.encode)
  return {
    schemaVersion: 1,
    ...data,
    blockCount: blocks.length,
    shotCount: shots.length,
    changedCount: changed.length,
    missingCount: missing.length,
    changed: changed.slice(0, limit),
    missing: missing.slice(0, limit).map((s) => s.id),
  }
}
export async function warm(
  film: Film,
  job: { shot?: string; changed?: boolean; limit?: number; signal?: AbortSignal },
  options: Options = {}
) {
  if (!!job.shot === !!job.changed) throw Error('Choose warm <shot> or warm --changed')
  const report = analyze(film, { shot: job.shot }, options)
  if (!report.incremental) throw Error('Declare all visual inputs before warming')
  const pending = report.shots.filter((s) => (job.shot ? s.id === job.shot : s.changed && s.encode > 0))
  const limit = integer(job.limit ?? 3, 'warm limit', 1, 10000)
  const session = openSession(film, options)
  const results = []
  try {
    for (const shot of pending.slice(0, limit)) {
      const result = await session.warm({ shot: shot.id, signal: job.signal })
      results.push({ shot: shot.id, ...result })
    }
    return { schemaVersion: 1, results, remaining: pending.slice(limit).map((s) => s.id) }
  } finally {
    await session.close()
  }
}
export async function frames(
  film: Film,
  job: { frames: number[]; folder: string; shot?: string; signal?: AbortSignal; incremental?: boolean },
  options: Options = {}
) {
  const { start, end } = select(film, { shot: job.shot })
  if (!job.frames.length) throw Error('Expected at least one frame')
  const samples = Array.from(new Set(job.frames.map((n) => integer(n, 'frame', 0, end - start - 1))))
  const folder = resolve(job.folder)
  const session = openSession(film, options)
  try {
    const results = []
    for (const n of samples) {
      const output = resolve(folder, 'f' + String(start + n).padStart(8, '0') + '.png')
      const result = await session.render({
        output,
        from: start + n,
        to: start + n + 1,
        signal: job.signal,
        incremental: job.incremental,
      })
      results.push({
        frame: result.start,
        offset: n,
        output,
        cached: result.cachedFrames === 1,
        encodedFrames: result.encodedFrames,
      })
    }
    return { schemaVersion: 1, shot: job.shot, results }
  } finally {
    await session.close()
  }
}
