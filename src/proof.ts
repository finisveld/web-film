import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hash } from './cache.js'
import { analyze } from './report.js'
import { integer, type Film, type Selection } from './plan.js'
import { openSession } from './render.js'
import { resolveProfile, type Options } from './profile.js'
import { CacheStore } from './store.js'

export interface ProofJob extends Selection {
  changed?: boolean
  limit?: number
  folder?: string
  check?: boolean
  incremental?: boolean
  signal?: AbortSignal
}
function strip(movie: string, file: string, frames: number) {
  const samples = Array.from(new Set([0, Math.floor(frames / 2), frames - 1]))
  const filter =
    'select=' +
    samples.map((f) => 'eq(n\\,' + f + ')').join('+') +
    ',scale=480:-2,tile=' +
    samples.length +
    'x1'
  execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-xerror', '-i', movie, '-vf', filter, '-frames:v', '1', file],
    { windowsHide: true }
  )
}
function difference(a: string, b: string, out: string) {
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-i',
      a,
      '-i',
      b,
      '-filter_complex',
      'blend=all_mode=difference',
      '-frames:v',
      '1',
      out,
    ],
    { windowsHide: true }
  )
}

/** Save each selected shot with handles. A failed review never advances its previous-frame pointer. */
export async function proof(film: Film, job: ProofJob = {}, options: Options = {}) {
  const dir = resolve(options.dir ?? '.')
  const folder = resolve(dir, job.folder ?? '.web-film/proofs')
  const report = analyze(film, {}, options, { incremental: job.incremental })
  const { cache, profile } = resolveProfile(film, options)
  if (!job.shot && !job.changed) throw Error('Use proof <shot> or proof --changed')
  if (job.changed && job.shot) throw Error('Choose a shot or --changed')
  const limit = integer(job.limit ?? (job.changed ? 3 : 1), 'review limit', 1, 10000)
  if (job.shot && !report.shots.some((s) => s.id === job.shot)) throw Error('Unknown shot ' + job.shot)
  const candidates = report.shots.filter((s) => (job.changed ? s.changed : s.id === job.shot))
  const session = openSession(film, options)
  const results = []
  try {
    for (const s of candidates.slice(0, limit)) {
      const handles = job.handles ?? Math.min(film.fps, film.frameCount)
      const selection = { shot: s.id, from: job.from, to: job.to, handles }
      const key = hash([film.namespace, film.name, s.id, profile, selection])
      const base = join(folder, s.id.replace(/[^A-Za-z0-9._-]/g, '_') + '-' + key.slice(0, 12))
      const pointer = join(base, 'last.json')
      const id = randomUUID()
      const current = join(base, id)
      const old = existsSync(pointer) ? JSON.parse(readFileSync(pointer, 'utf8')) : undefined
      const previous = old && /^[a-f0-9-]{36}$/.test(old.id) ? join(base, old.id, 'after.png') : undefined
      mkdirSync(current, { recursive: true })
      const tmp = join(base, id + '.tmp')
      try {
        const output = join(current, 'clip.mp4')
        const result = await session.render({
          ...selection,
          output,
          signal: job.signal,
          check: job.check,
          incremental: job.incremental,
          deferReview: true,
        })
        const after = join(current, 'after.png')
        strip(output, after, result.outputFrames)
        const before =
          previous && existsSync(previous) && old.count === result.outputFrames
            ? join(current, 'before.png')
            : undefined
        const diff = before ? join(current, 'difference.png') : undefined
        if (previous && before && diff) {
          copyFileSync(previous, before)
          difference(before, after, diff)
        }
        const review = join(current, 'review.json')
        const record = { shot: s.id, review, after, before, diff, handles, reasons: s.reasons, ...result }
        writeFileSync(review, JSON.stringify(record, null, 2) + '\n')
        writeFileSync(tmp, JSON.stringify({ id, count: result.outputFrames }))
        job.signal?.throwIfAborted()
        if (!result.fallback) {
          renameSync(tmp, pointer)
          if (result.manifest) {
            const store = new CacheStore(cache)
            try {
              store.markDelivered(result.manifest.id)
            } finally {
              store.close()
            }
          }
        }
        results.push(record)
      } catch (e) {
        rmSync(current, { recursive: true, force: true })
        throw e
      } finally {
        rmSync(tmp, { force: true })
      }
    }
    return { results, remaining: candidates.slice(limit).map((s) => s.id) }
  } finally {
    await session.close()
  }
}
