import { mkdirSync, mkdtempSync, renameSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { snapshot, fileDigest } from './cache.js'
import { CacheStore, timingProfile, type Reference } from './store.js'
import { assemble, compare, decodeFrame, Incompatible, inspect, split, type Piece } from './media.js'
import { plan, type Block, type Film, type Selection } from './plan.js'
import { resolveProfile, type Options } from './profile.js'
import { setTimeout as delay } from 'node:timers/promises'
import type { browserCapture } from './browser.js'
import type { canvasCapture } from './canvas.js'

export interface Job extends Selection {
  output: string
  dense?: boolean
  /** Defaults to true for films with a declared visual input set. */
  incremental?: boolean
  check?: boolean
  /** Finishing, warming and proof jobs can defer the change baseline until delivery. */
  deferReview?: boolean
  signal?: AbortSignal
  /** Fires after a bounded batch is safe to reuse, including on an interrupted job. */
  onCheckpoint?: (progress: { frames: number; total: number; batches: number }) => void
}

type Engine = ReturnType<typeof browserCapture> | ReturnType<typeof canvasCapture>
type Run = Awaited<ReturnType<Engine['capture']>>
const size = (b: Block) => b.end - b.start
/** Batches have a uniform stride and an optional short tail, as required by seek2mp4. */
export function batches(blocks: Block[], limit: number) {
  const groups = new Map<number, Block[]>()
  for (const b of blocks) {
    const xs = groups.get(size(b)) ?? []
    xs.push(b)
    groups.set(size(b), xs)
  }
  const packs: Block[][] = []
  for (const [stride, group] of [...groups.entries()].sort(([a], [b]) => b - a)) {
    const tail = packs.at(-1)
    if (tail && tail.length < limit && size(tail.at(-1)!) === size(tail[0]!) && stride < size(tail[0]!))
      tail.push(group.shift()!)
    for (let i = 0; i < group.length; i += limit) packs.push(group.slice(i, i + limit))
  }
  return packs
}
export function protectOutput(output: string, inputs: string[]) {
  const identity = (file: string) => {
    const path = existsSync(file) ? realpathSync(file) : resolve(file)
    return process.platform === 'win32' ? path.toLowerCase() : path
  }
  const path = identity(output)
  if (inputs.some((input) => identity(input) === path)) throw Error('Output would replace a film input')
}

export function openSession(input: Film, options: Options = {}) {
  const film = structuredClone(input)
  const { dir, settings, profile, cache, seconds, batchSize } = resolveProfile(film, options)
  const root = mkdtempSync(join(tmpdir(), 'web-film-'))
  let engine: Engine | undefined, suffix: Engine | undefined
  let busy = false
  let closing: Promise<void> | undefined
  async function worker(body: boolean) {
    if (body)
      return (suffix ??= (await import('./browser.js')).browserCapture(
        film.tail!.reference,
        dir,
        root,
        settings
      ))
    if (!engine)
      engine =
        film.backend === 'canvas'
          ? (await import('./canvas.js')).canvasCapture(film, dir, settings)
          : (await import('./browser.js')).browserCapture(film, dir, root, settings)
    return engine
  }

  async function run(job: Job, warming = false) {
    const startTime = performance.now()
    const { signal } = job
    const output = resolve(job.output)
    if (job.dense && job.incremental) throw Error('Choose dense or incremental mode')
    if (job.dense && job.check) throw Error('Comparisons require an optimized candidate')
    const png = extname(output).toLowerCase() === '.png'
    const p = plan(film, job, seconds, job.dense)
    if (png ? p.outputFrames !== 1 : extname(output).toLowerCase() !== '.mp4')
      throw Error('Expected an MP4 output or one frame for PNG')
    if (job.incremental && film.inputs === undefined)
      throw Error('Declare inputs before using incremental mode. Use [] for a self-contained document.')
    const before = snapshot(film, dir, profile)
    const tracks = [
      ...(film.finish?.timeline?.cues.flatMap((c) => [c.source, ...Object.values(c.takes ?? {})]) ?? []),
      ...(film.finish?.inputs ?? []),
      film.finish?.audio,
      film.finish?.subtitles,
      film.finish?.metadata,
    ]
    protectOutput(output, [
      ...before.paths,
      ...tracks.filter((v): v is string => !!v).map((v) => resolve(dir, v)),
    ])
    const enabled = (job.incremental ?? film.inputs !== undefined) && !job.dense
    if (warming && !enabled) throw Error('Warming needs a declared, cacheable input set')
    mkdirSync(dirname(output), { recursive: true })
    const work = mkdtempSync(join(dirname(output), '.web-film-'))
    const candidate = join(work, 'candidate.mp4'),
      dense = join(work, 'dense.mp4')
    const image = join(work, 'frame.png')
    const runs: Run[] = []
    const elapsed = {
      prepareMs: Math.round(performance.now() - startTime),
      cacheMs: 0,
      captureMs: 0,
      assemblyMs: 0,
      validationMs: 0,
      waitingMs: 0,
    }
    let strategy: 'reuse' | 'incremental' | 'continuous' | 'dense' = 'reuse'
    let cachedFrames = 0,
      duplicateFrames = 0,
      batch = 0
    let fallback: string | undefined
    let comparison: ReturnType<typeof compare> | undefined
    let manifest: { id: string; file: string } | undefined
    let store: CacheStore | undefined
    const references: Reference[] = []
    let video = candidate
    let decodeAt = 0
    function frozen() {
      signal?.throwIfAborted()
      if (!before.current()) throw Error('Film inputs changed during rendering. Run the job again.')
    }
    function timed<T>(field: keyof typeof elapsed, fn: () => T) {
      const start = performance.now()
      try {
        return fn()
      } finally {
        elapsed[field] += performance.now() - start
      }
    }
    async function capture(blocks: Block[], file: string, body = false, warm = false) {
      signal?.throwIfAborted()
      const time = performance.now()
      const shift = body ? film.tail!.from - film.tail!.start : 0
      const mapped = shift
        ? blocks.map((b) => ({ ...b, start: b.start + shift, end: b.end + shift, source: b.source + shift }))
        : blocks
      const result = await (
        await worker(body)
      ).capture(mapped, file, before.full, signal, warm && !options.reloadPage)
      elapsed.captureMs += performance.now() - time
      runs.push(result)
      return result
    }
    async function build(blocks: Block[], path: string, cache?: CacheStore) {
      const pieces = new Map<number, Piece>(),
        objects = new Map<number, string>()
      const sources = new Map<number, number>()
      const pending: Block[] = [],
        unique = new Map<string, number>()
      // Repeated placements become reusable together with their source, which
      // may still be waiting on a different renderer at an earlier checkpoint.
      const repeats = new Map<number, number>()
      let reusable = 0
      function remember(b: Block, hit: { piece: Piece; id: string }) {
        pieces.set(b.start, hit.piece)
        objects.set(b.start, hit.id)
        reusable += size(b) + (repeats.get(b.start) ?? 0)
      }
      function lookup(b: Block) {
        const hit = timed('cacheMs', () => cache?.lookup(before.key(b), size(b)))
        if (!hit) return false
        remember(b, hit)
        cachedFrames += size(b)
        return true
      }
      for (const b of blocks) {
        if (b.source !== b.start) continue
        const key = before.key(b)
        const first = cache && unique.get(key)
        sources.set(b.start, first ?? b.start)
        if (first !== undefined) {
          duplicateFrames += size(b)
          if (pieces.has(first)) reusable += size(b)
          else repeats.set(first, (repeats.get(first) ?? 0) + size(b))
          continue
        }
        unique.set(key, b.start)
        if (!lookup(b)) pending.push(b)
      }
      // A fresh dense check samples the entire original edit, including the join.
      const tail = path === candidate && !job.dense ? film.tail : undefined
      const queue = tail
        ? [
            ...batches(
              pending.filter((b) => b.start < tail.start),
              batchSize
            ),
            ...batches(
              pending.filter((b) => b.start >= tail.start),
              batchSize
            ),
          ]
        : film.backend === 'canvas'
          ? Array.from({ length: Math.ceil(pending.length / batchSize) }, (_, i) =>
              pending.slice(i * batchSize, (i + 1) * batchSize)
            )
          : batches(pending, batchSize)
      // Only the exact, ordered, unabridged timeline can become the checked picture directly.
      let adopted = false
      let backoff = 50
      while (queue.length) {
        signal?.throwIfAborted()
        const wanted = queue.shift()!
        const pack: Block[] = [],
          waiting: Block[] = []
        for (const b of wanted) {
          if (cache) {
            const key = before.key(b)
            if (!cache.claim(key)) {
              waiting.push(b)
              continue
            }
            if (lookup(b)) {
              cache.release(key)
              continue
            }
          }
          pack.push(b)
        }
        if (waiting.length) queue.push(waiting)
        if (!pack.length) {
          if (waiting.length) {
            const wait = performance.now()
            await delay(backoff, undefined, { signal })
            elapsed.waitingMs += performance.now() - wait
            backoff = Math.min(backoff * 2, 750)
          }
          continue
        }
        backoff = 50
        const file = join(work, ++batch + '.mp4')
        const result = await capture(
          pack,
          file,
          !!tail && pack[0]!.start >= tail.start,
          path === candidate && !job.dense
        )
        const encoded = timed('validationMs', () => split(file, film, pack))
        timed('validationMs', frozen)
        timed('cacheMs', () => {
          pack.forEach((b, i) => {
            const piece = encoded[i]!
            if (cache) remember(b, cache.commitPiece(before.key(b), piece))
            else pieces.set(b.start, piece)
          })
          cache?.sample(
            timingProfile(before.identity.profile, film.backend, settings.workers),
            result.frames,
            result.ms
          )
        })
        const complete =
          !warming &&
          film.backend === 'canvas' &&
          pack.length === blocks.length &&
          pack.every((b, i) => b === blocks[i])
        if (complete) {
          renameSync(file, path)
          adopted = true
        }
        if (path === candidate) strategy = job.dense ? 'dense' : complete ? 'continuous' : 'incremental'
        if (cache) {
          if (!adopted) rmSync(file, { force: true })
          job.onCheckpoint?.({
            frames: reusable,
            total: p.uniqueFrames,
            batches: batch,
          })
          signal?.throwIfAborted()
        }
      }
      if (warming) return // No picture is assembled for a cache-only job.
      const byStart = new Map(blocks.map((b) => [b.start, b]))
      const ordered = blocks.map((b) => {
        const source = sources.get(b.source)!
        const piece = pieces.get(source)
        if (!piece) throw Error('Missing source block')
        if (cache)
          references.push({
            start: b.start,
            end: b.end,
            action: before.key(byStart.get(source)!),
            object: objects.get(source)!,
          })
        return piece
      })
      if (adopted) return
      const time = performance.now()
      await assemble(path, film, ordered)
      elapsed.assemblyMs += performance.now() - time
    }

    try {
      signal?.throwIfAborted()
      if (enabled) store = new CacheStore(cache)
      const unsafe =
        store?.quarantined(before.full) ??
        (store && p.blocks.some((b) => store!.blocked(before.key(b))) ? 'Blocked render action' : undefined)
      if (unsafe && warming) throw Error('Cannot warm a quarantined revision. ' + unsafe)
      const reference = () => plan(film, job, seconds, true).blocks
      // A frame request can decode the matching GOP of a completed master or proof.
      let frameHit: Piece | undefined
      if (png && store && !unsafe && !job.check) {
        const full = plan(film, {}, seconds)
        const block = full.blocks.find((b) => b.start <= p.start && b.end > p.start)!
        const source = full.blocks.find((b) => b.start === block.source)!
        const hit = timed('cacheMs', () => store!.lookup(before.key(source), size(source)))
        if (hit) {
          frameHit = hit.piece
          decodeAt = p.start - block.start
          cachedFrames = 1
        }
      }
      try {
        if (frameHit) {
          await assemble(candidate, film, [frameHit])
        } else if (unsafe) {
          fallback = 'Using dense render. ' + unsafe
          await build(reference(), dense)
          video = dense
        } else {
          await build(p.blocks, candidate, png ? undefined : store)
          if (job.check) {
            await build(reference(), dense)
            const suspect = new Set<string>()
            let index = 0
            comparison = timed('validationMs', () =>
              compare(dense, candidate, p.outputFrames, p.start, (frame) => {
                while (index < references.length && references[index]!.end <= frame) index++
                if (references[index]) suspect.add(references[index]!.action)
              })
            )
            if (!comparison.exact) {
              fallback = 'Decoded frames differ. Kept the dense render.'
              video = dense
              store?.quarantine(before.full, [...suspect], fallback)
            }
          }
        }
      } catch (e) {
        if (!(e instanceof Incompatible) || warming) throw e
        decodeAt = 0
        fallback = 'Using continuous dense render. ' + e.message
        store?.quarantine(before.full, [], fallback)
        video = join(work, 'continuous.mp4')
        const blocks: Block[] = []
        for (let f = p.start; f < p.end; f += p.blockFrames)
          blocks.push({ start: f, end: Math.min(f + p.blockFrames, p.end), source: f, shots: [] })
        await capture(blocks, video)
        timed('validationMs', () => inspect(video, film, p.outputFrames))
      }
      if (png) decodeFrame(video, image, decodeAt)
      timed('validationMs', frozen)
      const deliver = () => {
        signal?.throwIfAborted()
        renameSync(png ? image : video, output)
      }
      if (!warming && store && !fallback && !png) {
        const timeline = {
          start: p.start,
          end: p.end,
          width: film.width,
          height: film.height,
          fps: film.fps,
          frameCount: film.frameCount,
          holds: film.holds,
          shots: film.shots?.map(({ id, start, end, source }) => ({
            id,
            start,
            end,
            clock: source && { offset: source.offset, rate: source.rate, duration: source.duration },
          })),
        }
        manifest = timed('cacheMs', () =>
          store!.publish(
            {
              identity: before.identity,
              profile,
              timeline,
              references,
              verification: comparison?.exact ? 'decoded' : 'structural',
              picture: fileDigest(video),
            },
            deliver,
            !job.deferReview
          )
        )
      } else if (!warming) deliver()
      return {
        output,
        start: p.start,
        end: p.end,
        width: film.width,
        height: film.height,
        fps: film.fps,
        outputFrames: p.outputFrames,
        strategy: fallback ? 'dense' : strategy,
        encodedFrames: runs.reduce((sum, r) => sum + r.frames, 0),
        cachedFrames,
        repeatedFrames: p.repeatedFrames,
        duplicateFrames,
        fallback,
        comparison,
        manifest,
        revision: before.full,
        runs,
        timings: Object.fromEntries(Object.entries(elapsed).map(([k, v]) => [k, Math.round(v)])),
        elapsedMs: Math.round(performance.now() - startTime),
      }
    } finally {
      try {
        store?.close()
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    }
  }
  return {
    async warm(job: Selection & Pick<Job, 'signal' | 'onCheckpoint'>) {
      if (busy || closing) throw Error('A renderer session accepts one job at a time while open')
      busy = true
      try {
        const { output, manifest, comparison, fallback, ...result } = await run(
          { ...job, output: join(root, 'warm.mp4'), incremental: true },
          true
        )
        return result
      } finally {
        busy = false
      }
    },
    async render(job: Job) {
      if (busy || closing) throw Error('A renderer session accepts one job at a time while open')
      busy = true
      try {
        return await run(job)
      } finally {
        busy = false
      }
    },
    close() {
      if (busy) return Promise.reject(Error('Await the current render before closing'))
      // Publish the shared promise before invoking either backend's cleanup.
      return (closing ??= Promise.resolve().then(async () => {
        try {
          try {
            await engine?.close()
          } finally {
            await suffix?.close()
          }
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }))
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
