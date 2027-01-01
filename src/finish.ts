import { expandAudio, audioInputs, mixAudio, audioEngine } from './audio.js'
import type { AudioTimeline } from './audio-plan.js'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve, join, extname } from 'node:path'
import { fileDigest, hash, snapshot } from './cache.js'
import { inspect } from './media.js'
import { protectOutput, render } from './render.js'
import { resolveProfile, type Options } from './profile.js'
import { CacheStore } from './store.js'
import type { Film } from './plan.js'

/** Commands are Node script argument vectors in the trusted project, never shell strings. */
export type FinishSpec = {
  audio?: string
  timeline?: AudioTimeline
  metadata?: string
  subtitles?: string
  language?: string
  chapters?: number
  inputs?: string[]
  prepare?: string[]
  verify?: string[]
}
export type MasterJob = { output: string; check?: boolean; signal?: AbortSignal; incremental?: boolean }
function streams(file: string) {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', file], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
  )
}
export function inspectMaster(file: string, film: Film, spec: FinishSpec = {}) {
  inspect(file, film, film.frameCount)
  const { streams: tracks, chapters } = streams(file)
  const all = (type: string) => tracks.filter((s: { codec_type: string }) => s.codec_type === type)
  const audio = all('audio')
  const subs = all('subtitle')
  if (
    all('video').length !== 1 ||
    audio.length !== Number(!!(spec.audio || spec.timeline)) ||
    subs.length !== Number(!!spec.subtitles)
  )
    throw Error('Unexpected master track layout')
  if (audio.length) {
    const { codec_name, sample_rate, duration, channels } = audio[0]
    if (
      codec_name !== 'aac' ||
      sample_rate !== '48000' ||
      channels < 1 ||
      !Number.isFinite(Number(duration)) ||
      Math.abs(Number(duration) - film.frameCount / film.fps) > Math.max(0.05, 1 / film.fps)
    )
      throw Error('Audio format or duration disagrees with the picture clock')
  }
  if (subs.length && (subs[0].codec_name !== 'mov_text' || Number(subs[0].nb_frames ?? 0) < 1))
    throw Error('Missing timed captions')
  if (spec.chapters !== undefined && spec.chapters !== chapters.length)
    throw Error('Incomplete chapter track')
  let end = 0
  for (const chapter of chapters) {
    const a = Number(chapter.start_time),
      b = Number(chapter.end_time)
    if (!(a >= end && b > a && b <= film.frameCount / film.fps + 0.05)) throw Error('Invalid chapter clock')
    end = b
  }
  return { frames: film.frameCount, chapters: chapters.length, audio: audio.length, subtitles: subs.length }
}
function mux(picture: string, out: string, spec: FinishSpec, file: (arg: string) => string) {
  const args = ['-nostdin', '-v', 'error', '-xerror', '-n', '-i', picture]
  const maps = ['-map', '0:v:0', '-c:v', 'copy']
  let index = 0
  if (spec.audio) {
    args.push('-i', file(spec.audio))
    maps.push('-map', String(++index) + ':a:0', '-c:a', 'aac', '-ar', '48000', '-b:a', '320k')
    if (spec.language) maps.push('-metadata:s:a:0', 'language=' + spec.language)
  }
  if (spec.subtitles) {
    args.push('-i', file(spec.subtitles))
    maps.push('-map', String(++index) + ':s:0', '-c:s', 'mov_text')
    if (spec.language) maps.push('-metadata:s:s:0', 'language=' + spec.language)
  }
  if (spec.metadata) {
    args.push('-f', 'ffmetadata', '-i', file(spec.metadata))
    maps.push('-map_metadata', String(++index), '-map_chapters', String(index))
  } else maps.push('-map_metadata', '-1', '-map_chapters', '-1')
  execFileSync('ffmpeg', [...args, ...maps, '-movflags', '+faststart', out], { windowsHide: true })
}

/** Publish a checked local candidate. Sound, captions and chapter edits leave picture keys intact. */
export async function master(film: Film, job: MasterJob, options: Options = {}) {
  if (film.previewOnly || options.quality === 'preview')
    throw Error('Preview-only sources cannot be mastered')
  if (!job.output || extname(job.output).toLowerCase() !== '.mp4') throw Error('Expected an MP4 master')
  const started = performance.now()
  const elapsed = (since: number) => Math.round(performance.now() - since)
  const finishTimings = {
    prepareMs: 0,
    pictureMs: 0,
    muxMs: 0,
    validationMs: 0,
    verifyMs: 0,
    deliveryMs: 0,
  }
  const { dir, profile, cache } = resolveProfile(film, options)
  const output = resolve(job.output)
  const spec = film.finish ?? {}
  if (spec.audio && spec.timeline) throw Error('Choose finish.audio or finish.timeline')
  const visual = snapshot(film, dir, profile)
  const inputs = [
    ...(spec.inputs ?? []),
    ...(spec.timeline ? audioInputs(spec.timeline) : []),
    spec.audio,
    spec.subtitles,
    spec.metadata,
    spec.prepare?.[0],
    spec.verify?.[0],
  ]
    .filter((f): f is string => !!f && !f.includes('{work}'))
    .map((f) => resolve(dir, f))
  if ((spec.prepare || spec.verify) && !spec.inputs)
    throw Error('Declare the finishing script inputs, including assets')
  protectOutput(output, [...inputs, ...visual.paths])
  const signature = () =>
    hash([
      visual.full,
      spec,
      inputs.map(fileDigest),
      spec.timeline && audioEngine(),
      fileDigest(fileURLToPath(new URL('./finish.js', import.meta.url))),
    ])
  const identity = signature()
  const receipts = join(dir, '.web-film', 'receipts')
  const receipt = join(receipts, hash(output) + '.json')
  let current
  try {
    current = existsSync(receipt) ? JSON.parse(readFileSync(receipt, 'utf8')) : undefined
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e
  }
  const eligible = film.inputs !== undefined && job.incremental !== false && !job.check
  job.signal?.throwIfAborted()
  if (
    eligible &&
    current?.identity === identity &&
    current.manifest &&
    existsSync(output) &&
    fileDigest(output) === current.checksum
  ) {
    const store = new CacheStore(cache)
    try {
      const manifest = store.manifest(current.manifest)
      if (
        manifest?.identity.full === visual.full &&
        !store.quarantined(visual.full) &&
        !manifest.references.some((r) => store.blocked(r.action)) &&
        visual.current() &&
        signature() === identity
      )
        return {
          output,
          receipt,
          identity,
          encodedFrames: 0,
          cachedFrames: film.frameCount,
          masterHit: true,
          checks: current.checks,
          runs: [],
          strategy: 'reuse' as const,
          finishTimings,
          elapsedMs: elapsed(started),
        }
    } finally {
      store.close()
    }
  }
  mkdirSync(dirname(output), { recursive: true })
  const work = mkdtempSync(join(dirname(output), '.web-film-master-'))
  const candidate = join(work, 'master.mp4')
  const picture = join(work, 'picture.mp4')
  const expand = (value: string) =>
    value.replaceAll('{work}', work).replaceAll('{picture}', picture).replaceAll('{master}', candidate)
  function run(args?: string[]) {
    job.signal?.throwIfAborted()
    if (!args) return 0
    if (!args.length) throw Error('Expected a Node script')
    const start = performance.now()
    execFileSync(process.execPath, args.map(expand), {
      windowsHide: true,
      cwd: dir,
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 8 * 1024 * 1024,
    })
    return elapsed(start)
  }
  const temp = receipt + '.' + randomUUID()
  try {
    const prepareStart = performance.now()
    run(spec.prepare)
    const mix = spec.timeline
      ? mixAudio(
          expandAudio(film, work),
          { output: join(work, 'timeline.wav'), signal: job.signal, incremental: job.incremental },
          options
        )
      : undefined
    finishTimings.prepareMs = elapsed(prepareStart)
    const pictureStart = performance.now()
    const result = await render(
      film,
      {
        output: picture,
        signal: job.signal,
        check: job.check,
        incremental: job.incremental,
        deferReview: true,
      },
      options
    )
    finishTimings.pictureMs = elapsed(pictureStart)
    if (job.check && !result.comparison?.exact)
      throw Error('Picture failed dense verification. Master unchanged.')
    const muxStart = performance.now()
    mux(picture, candidate, mix ? { ...spec, audio: mix.output } : spec, (arg) => resolve(dir, expand(arg)))
    finishTimings.muxMs = elapsed(muxStart)
    const validationStart = performance.now()
    const checks = inspectMaster(candidate, film, spec)
    finishTimings.validationMs = elapsed(validationStart)
    const checksum = fileDigest(candidate)
    finishTimings.verifyMs = run(spec.verify)
    if (spec.verify && checksum !== fileDigest(candidate)) throw Error('Verification modified the candidate')
    const deliveryStart = performance.now()
    if (snapshot(film, dir, profile).full !== visual.full || signature() !== identity)
      throw Error('Master inputs changed during finishing')
    const record = {
      identity,
      output,
      checks,
      manifest: result.manifest?.id,
      checksum,
      profile,
    }
    mkdirSync(receipts, { recursive: true })
    writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', flush: true })
    job.signal?.throwIfAborted()
    // A stale receipt is harmless because every hit checks the complete candidate checksum.
    renameSync(temp, receipt)
    renameSync(candidate, output)
    if (result.manifest) {
      const store = new CacheStore(cache)
      try {
        store.markDelivered(result.manifest.id)
      } finally {
        store.close()
      }
    }
    finishTimings.deliveryMs = elapsed(deliveryStart)
    return {
      output,
      receipt,
      identity,
      checks,
      masterHit: false,
      audioMix: mix && {
        cachedBlocks: mix.cachedBlocks,
        mixedBlocks: mix.mixedBlocks,
        snapshot: mix.snapshot,
      },
      manifest: result.manifest,
      encodedFrames: result.encodedFrames,
      cachedFrames: result.cachedFrames,
      timings: result.timings,
      strategy: result.strategy,
      runs: result.runs,
      finishTimings,
      fallback: result.fallback,
      elapsedMs: elapsed(started),
    }
  } finally {
    rmSync(temp, { force: true })
    rmSync(work, { recursive: true, force: true })
  }
}
