import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { createRenderer, type Renderer } from 'seek2mp4'
import { digest, recall, remember, snapshot } from './cache.js'
import { stage } from './page.js'
import { assemble, compare, decodeFrame, Incompatible, inspect, split, type Piece } from './media.js'
import { integer, plan, validate, type Block, type Film, type Selection } from './plan.js'

export * from './plan.js'
export { compare, inspect } from './media.js'

export interface Options {
  dir?: string
  cache?: string
  workers?: number
  segmentSeconds?: number
  encoder?: 'auto' | 'nvenc' | 'x264'
  preset?: 'quality' | 'balanced' | 'fast'
  qp?: number
  quality?: 'master' | 'preview'
  /** Distinguish driver, machine or font profiles managed outside the job. */
  profile?: string
}

export interface Job extends Selection {
  output: string
  dense?: boolean
  incremental?: boolean
  /** Compare against a fresh dense render. Fall back to dense on any pixel difference. */
  check?: boolean
  signal?: AbortSignal
}

export function openSession(input: Film, options: Options = {}) {
  const film = structuredClone(input)
  validate(film)
  const dir = resolve(options.dir ?? '.')
  const cache = resolve(dir, options.cache ?? '.web-film/cache')
  const seconds = integer(options.segmentSeconds ?? 2, 'segment seconds', 1, 60)
  const quality = options.quality ?? 'master'
  const settings = {
    width: film.width,
    height: film.height,
    fps: film.fps,
    workers: integer(options.workers ?? 2, 'workers', 1, 32),
    encoder: options.encoder ?? 'auto',
    preset: options.preset ?? (quality === 'preview' ? 'balanced' : 'quality'),
    qp: integer(options.qp ?? 11, 'QP', 0, 51),
    seek: 'custom' as const,
    loadTimeout: 120_000,
  }
  if (
    !['master', 'preview'].includes(quality) ||
    !['quality', 'balanced', 'fast'].includes(settings.preset) ||
    !['auto', 'nvenc', 'x264'].includes(settings.encoder)
  )
    throw Error('Invalid rendering profile')
  const profile = { settings, seconds, quality, profile: options.profile }
  const root = mkdtempSync(join(tmpdir(), 'web-film-'))
  let renderer: Renderer | undefined
  let busy = false,
    closed = false

  async function capture(blocks: Block[], file: string, revision: string, signal?: AbortSignal) {
    const html = stage(film, dir, blocks, seconds * film.fps)
    const entry = join(root, digest(revision, html) + '.html')
    if (!existsSync(entry)) writeFileSync(entry, html)
    const frames = blocks.reduce((sum, b) => sum + b.end - b.start, 0)
    signal?.throwIfAborted()
    renderer ??= await createRenderer({ ...settings, entry })
    const result = await renderer.render({
      entry,
      output: file,
      duration: frames / film.fps,
      segmentSeconds: seconds,
      audio: 'none',
      signal,
    })
    if (result.frames !== frames) throw Error('Incomplete capture')
    return {
      frames: result.frames,
      encoder: result.encoder,
      workers: result.workers,
      ms: Math.round(result.wallMs),
    }
  }

  async function run(job: Job) {
    const started = performance.now()
    const output = resolve(job.output)
    if (job.dense && job.incremental) throw Error('Choose dense or incremental mode')
    const png = extname(output).toLowerCase() === '.png'
    const p = plan(film, job, seconds, job.dense)
    if (png ? p.outputFrames !== 1 : extname(output).toLowerCase() !== '.mp4')
      throw Error('Expected an MP4 output or one frame for PNG')
    if (job.incremental && film.inputs === undefined)
      throw Error('Declare inputs before using incremental mode. Use [] for a self-contained document.')
    const before = snapshot(film, dir, profile)
    if (before.paths.includes(output)) throw Error('Output would replace a film input')
    const incremental = !!job.incremental && !job.dense && !png
    mkdirSync(dirname(output), { recursive: true })
    const work = mkdtempSync(join(dirname(output), '.web-film-'))
    const candidate = join(work, 'candidate.mp4')
    const dense = join(work, 'dense.mp4')
    const compact = join(work, 'source.mp4')
    const image = join(work, 'frame.png')
    const pieces = new Map<number, Piece>()
    const missing: Block[] = []
    const runs: Awaited<ReturnType<typeof capture>>[] = []
    let cachedFrames = 0
    let fallback: string | undefined
    let comparison: ReturnType<typeof compare> | undefined
    let video = candidate
    try {
      job.signal?.throwIfAborted()
      for (const block of p.blocks) {
        if (block.source !== block.start) continue
        const cached = incremental ? recall(cache, before.key(block), block.end - block.start) : undefined
        if (cached) {
          pieces.set(block.start, cached)
          cachedFrames += block.end - block.start
        } else missing.push(block)
      }
      if (missing.length) runs.push(await capture(missing, compact, before.full, job.signal))
      const reused = cachedFrames + p.repeatedFrames
      if (!reused) {
        inspect(compact, film, p.outputFrames)
        video = compact
      }
      if (reused || incremental) {
        try {
          if (missing.length) {
            const encoded = split(compact, film, missing)
            missing.forEach((block, i) => pieces.set(block.start, encoded[i]!))
          }
          if (reused)
            assemble(
              candidate,
              film,
              p.blocks.map((block) => pieces.get(block.source)!)
            )
        } catch (e) {
          if (!(e instanceof Incompatible)) throw e
          fallback = e.message
          if (reused) {
            runs.push(await capture(p.blocks, dense, before.full, job.signal))
            inspect(dense, film, p.outputFrames)
            video = dense
          }
        }
      }
      if (job.check && !fallback) {
        runs.push(await capture(p.blocks, dense, before.full, job.signal))
        inspect(dense, film, p.outputFrames)
        comparison = compare(dense, video, p.outputFrames, p.start)
        if (!comparison.exact) {
          fallback = 'Decoded frames differ. Kept the dense render.'
          video = dense
        }
      }
      if (png) decodeFrame(video, image)
      job.signal?.throwIfAborted()
      if (snapshot(film, dir, profile).full !== before.full)
        throw Error('Film inputs changed during rendering. Run the job again.')
      if (incremental && !fallback) {
        for (const block of missing) remember(cache, before.key(block), pieces.get(block.start)!)
      }
      job.signal?.throwIfAborted()
      renameSync(png ? image : video, output)
      return {
        output,
        start: p.start,
        end: p.end,
        width: film.width,
        height: film.height,
        fps: film.fps,
        outputFrames: p.outputFrames,
        encodedFrames: runs.reduce((sum, r) => sum + r.frames, 0),
        cachedFrames,
        repeatedFrames: p.repeatedFrames,
        fallback,
        comparison,
        runs,
        elapsedMs: Math.round(performance.now() - started),
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }

  return {
    async render(job: Job) {
      if (busy || closed) throw Error('A renderer session accepts one job at a time while open')
      busy = true
      try {
        return await run(job)
      } finally {
        busy = false
      }
    },
    async close() {
      if (closed) return
      if (busy) throw Error('Await the current render before closing')
      closed = true
      try {
        await renderer?.close()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  }
}

export async function render(film: Film, job: Job, options?: Options) {
  const session = openSession(film, options)
  try {
    return await session.render(job)
  } finally {
    await session.close()
  }
}
