import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileDigest } from './cache.js'
import { audioCache, audioKey } from './audio-cache.js'
import {
  compileAudio,
  type AudioOverrides,
  type AudioTimeline,
  type AudioCue,
  type Envelope,
} from './audio-plan.js'
import { addLayer, masterPcm, waveFile } from './audio-pcm.js'
import { decodeSource, processSource } from './audio-source.js'
import type { AudioSnapshot } from './audio-diff.js'
import type { Film } from './plan.js'
import type { Options } from './profile.js'
import { protectOutput } from './render.js'

export const audioRate = 48000
/** Route an existing stereo PCM WAV without decoding a long mix into memory. */
export function premix(source: string, duration: number): AudioTimeline {
  return { buses: [{ id: 'master' }], cues: [{ id: 'mix', bus: 'master', source, at: 0, duration }] }
}
export const sound = (cue: AudioCue): AudioCue => cue

/** A linear multiplier envelope for a bus, or for the entire mix. */
export function duck({
  at,
  duration,
  gain,
  attack = 0.02,
  release = 0.15,
}: {
  at: number
  duration: number
  gain: number
  attack?: number
  release?: number
}): Envelope {
  if (
    ![at, duration, gain, attack, release].every(Number.isFinite) ||
    attack <= 0 ||
    release <= 0 ||
    duration <= 0 ||
    gain > 0 ||
    at < attack
  )
    throw Error('Invalid duck timing or gain')
  const low = 10 ** (gain / 20)
  return [
    [at - attack, 1],
    [at, low],
    [at + duration, low],
    [at + duration + release, 1],
  ]
}

export function audioInputs(timeline: AudioTimeline) {
  return [...new Set(timeline.cues.flatMap((c) => [c.source, ...Object.values(c.takes ?? {})]))]
}

export function audioEngine() {
  return audioKey([
    ...['audio', 'audio-pcm', 'audio-plan', 'audio-source'].map((name) =>
      fileDigest(fileURLToPath(new URL('./' + name + '.js', import.meta.url)))
    ),
    execFileSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true }),
  ])
}

export function audioTimeline(film: Film) {
  const timeline = film.finish?.timeline
  if (!timeline) throw Error('Expected finish.timeline for audio operations')
  if (film.finish?.audio) throw Error('Choose finish.audio or finish.timeline')
  return timeline
}

export type AudioJob = AudioOverrides & {
  output: string
  from?: number
  to?: number
  incremental?: boolean
  signal?: AbortSignal
}

export function inspectAudio(film: Film, overrides: AudioOverrides = {}, options: Options = {}) {
  const dir = resolve(options.dir ?? '.')
  const timeline = audioTimeline(film)
  const frames = Math.round((film.frameCount * audioRate) / film.fps)
  const plan = compileAudio(timeline, film.frameCount / film.fps, overrides)
  const version = audioEngine()
  const digest = new Map<string, string>()
  const cues = plan.cues.map((c) => {
    const path = resolve(dir, c.source)
    if (!digest.has(path)) digest.set(path, fileDigest(path))
    const content = digest.get(path)!
    const bus = plan.buses.find((b) => b.id === c.bus)!
    const key = audioKey([
      content,
      c.skip,
      c.count,
      c.process,
      c.gain,
      c.pan,
      c.fadeIn,
      c.fadeOut,
      c.level,
      bus.level,
    ])
    return { ...c, content, key, end: c.start + c.count }
  })
  const masterKey = audioKey([version, plan.drive, plan.outputGain, plan.level])
  const snapshot: AudioSnapshot = {
    frames,
    masterKey,
    cues: cues.map(({ id, bus, start, end, key, enabled }) => ({ id, bus, start, end, key, enabled })),
  }
  return { ...plan, cues, version, rate: audioRate, snapshot }
}

function applyBus(buffer: Float64Array, start: number, points: Envelope) {
  let index = 0
  for (let i = 0; i < buffer.length; i += 2) {
    const t = (start + i / 2) / audioRate
    while (index < points.length - 1 && points[index + 1]![0] <= t) index++
    const [a, x] = points[index]!,
      next = points[index + 1]
    const gain = next && t > a ? x + ((next[1] - x) * (t - a)) / (next[0] - a) : x
    buffer[i] = buffer[i]! * gain
    buffer[i + 1] = buffer[i + 1]! * gain
  }
}

export function audioProtection(film: Film, dir: string) {
  const s = film.finish!
  return [
    ...audioInputs(audioTimeline(film)),
    ...(s.inputs ?? []),
    s.prepare?.[0],
    s.verify?.[0],
    s.metadata,
    s.subtitles,
    film.entry,
    ...(film.inputs ?? []),
    ...(film.shots?.flatMap((x) => x.inputs ?? []) ?? []),
    ...(film.guards ?? []),
  ]
    .filter((f): f is string => !!f && !f.includes('{work}'))
    .map((f) => resolve(dir, f))
}

export function writeAudioOutput(output: string, bytes: Buffer) {
  mkdirSync(dirname(output), { recursive: true })
  const tmp = mkdtempSync(join(dirname(output), '.web-film-audio-'))
  try {
    const path = join(tmp, 'candidate')
    writeFileSync(path, bytes, { flag: 'wx' })
    renameSync(path, output)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Mix in one-second PCM blocks. Clip and bus envelopes always run on the
 * full program clock, even for an audition starting between two blocks. */
export function mixAudio(film: Film, job: AudioJob, options: Options = {}) {
  job.signal?.throwIfAborted()
  const dir = resolve(options.dir ?? '.')
  const output = resolve(job.output)
  if (extname(output).toLowerCase() !== '.wav') throw Error('Expected a WAV mix')
  const { mute, solo, takes } = job
  const plan = inspectAudio(film, { mute, solo, takes }, options)
  protectOutput(output, audioProtection(film, dir))
  const from = job.from ?? 0,
    to = job.to ?? film.frameCount
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    from >= to ||
    to > film.frameCount
  )
    throw Error('Invalid audio frame range')
  const begin = Math.round((from * audioRate) / film.fps),
    end = Math.round((to * audioRate) / film.fps)
  // A unity, full-length PCM source needs no resampling, dithering or new peak.
  // This also handles multi-hour narration without materializing a float buffer.
  const single = plan.cues.length === 1 ? plan.cues[0] : undefined
  if (
    single &&
    single.start === 0 &&
    single.count === plan.snapshot.frames &&
    !single.skip &&
    !single.process &&
    !single.gain &&
    !single.pan &&
    !single.fadeIn &&
    !single.fadeOut &&
    !single.level &&
    !plan.buses.some((b) => b.level) &&
    !plan.level &&
    !plan.drive &&
    !plan.outputGain &&
    /\.wav$/i.test(single.source)
  ) {
    const file = resolve(dir, single.source)
    const header = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'a:0',
          '-show_entries',
          'stream=codec_name,channels,sample_rate,duration_ts,time_base',
          '-of',
          'json',
          file,
        ],
        { encoding: 'utf8', windowsHide: true }
      )
    ).streams[0]
    if (
      (header?.channels === 2 || header?.channels === 1) &&
      header.time_base === '1/48000' &&
      ['pcm_s16le', 'pcm_s24le', 'pcm_f32le'].includes(header.codec_name)
    ) {
      const length = Number(header.duration_ts)
      if (!Number.isSafeInteger(length) || Math.abs(length - single.count) >= audioRate / film.fps)
        throw Error('Existing mix duration disagrees with picture clock')
      mkdirSync(dirname(output), { recursive: true })
      const tmp = mkdtempSync(join(dirname(output), '.web-film-audio-'))
      const candidate = join(tmp, 'mix.wav')
      try {
        if (single.enabled && header.channels === 2 && begin === 0 && end === length)
          copyFileSync(file, candidate)
        else
          execFileSync(
            'ffmpeg',
            [
              '-nostdin',
              '-v',
              'error',
              '-xerror',
              '-ss',
              (begin / audioRate).toFixed(9),
              '-i',
              file,
              '-af',
              (header.channels === 1 ? 'pan=stereo|c0=c0|c1=c0,' : '') +
                (single.enabled ? '' : 'volume=0,') +
                'apad=whole_len=' +
                (end - begin) +
                ',atrim=end_sample=' +
                (end - begin),
              '-c:a',
              header.codec_name,
              candidate,
            ],
            { windowsHide: true }
          )
        if (fileDigest(file) !== single.content) throw Error('Premix changed during export')
        job.signal?.throwIfAborted()
        renameSync(candidate, output)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
      return {
        output,
        from,
        to,
        rate: audioRate,
        samples: end - begin,
        cachedBlocks: 0,
        mixedBlocks: 0,
        processedClips: 0,
        cachedClips: 0,
        snapshot: plan.snapshot,
      }
    }
  }
  const cache =
    job.incremental === false ? undefined : resolve(dir, options.cache ?? '.web-film', 'audio-cache')
  const decoded = new Map<string, Float32Array>(),
    layers = new Map<string, Float32Array>()
  let cachedBlocks = 0,
    mixedBlocks = 0,
    processedClips = 0,
    cachedClips = 0
  function samples(c: (typeof plan.cues)[number]) {
    const key = audioKey(['clip', plan.version, c.content, c.skip, c.count, c.process])
    if (!layers.has(key)) {
      const { data, hit } = audioCache(cache, key, () => {
        if (!decoded.has(c.content)) {
          const file = resolve(dir, c.source)
          const raw = decodeSource(file)
          if (fileDigest(file) !== c.content) throw Error('Audio input changed while decoding')
          decoded.set(c.content, raw)
        }
        const clip = processSource(decoded.get(c.content)!, c.skip, c.count, c.process)
        return Buffer.from(clip.buffer, clip.byteOffset, clip.byteLength)
      })
      if (data.length !== c.count * 8) throw Error('Invalid processed clip length for ' + c.id)
      if (hit) cachedClips++
      else processedClips++
      layers.set(key, new Float32Array(data.buffer, data.byteOffset, data.length / 4))
    }
    return layers.get(key)!
  }
  const chunks: Buffer[] = []
  for (let start = Math.floor(begin / audioRate) * audioRate; start < end; start += audioRate) {
    job.signal?.throwIfAborted()
    const stop = Math.min(start + audioRate, plan.snapshot.frames)
    const active = plan.cues.filter((c) => c.enabled && c.start < stop && c.end > start)
    const groups = plan.buses
      .map((bus) => ({ bus, clips: active.filter((c) => c.bus === bus.id) }))
      .filter((g) => g.clips.length)
    const key = audioKey([
      'block',
      plan.snapshot.masterKey,
      start,
      stop,
      groups.map((g) => g.clips.map((c) => [c.key, c.start])),
    ])
    const { data, hit } = audioCache(cache, key, () => {
      const mix = new Float64Array((stop - start) * 2)
      for (const { bus, clips } of groups) {
        const layer = new Float64Array(mix.length)
        for (const c of clips) addLayer(layer, start, { ...c, samples: samples(c) })
        if (bus.level?.length) applyBus(layer, start, bus.level)
        for (let i = 0; i < mix.length; i++) mix[i] = mix[i]! + layer[i]!
      }
      return masterPcm(mix, start, plan.level, plan.drive || undefined, plan.outputGain)
    })
    if (hit) cachedBlocks++
    else mixedBlocks++
    if (data.length !== (stop - start) * 4) throw Error('Invalid audio block length')
    chunks.push(data.subarray(Math.max(begin - start, 0) * 4, (Math.min(stop, end) - start) * 4))
  }
  const pcm = Buffer.concat(chunks)
  if (pcm.length !== (end - begin) * 4) throw Error('Incomplete audio range')
  job.signal?.throwIfAborted()
  const checked = new Set<string>()
  for (const cue of plan.cues) {
    if (checked.has(cue.source)) continue
    if (fileDigest(resolve(dir, cue.source)) !== cue.content) throw Error('Audio input changed during mix')
    checked.add(cue.source)
  }
  writeAudioOutput(output, waveFile(pcm))
  return {
    output,
    from,
    to,
    rate: audioRate,
    samples: end - begin,
    cachedBlocks,
    mixedBlocks,
    processedClips,
    cachedClips,
    snapshot: plan.snapshot,
  }
}

/** Resolve prepared inputs on a copy, never in the author's config. */
export function expandAudio(film: Film, work: string): Film {
  const timeline = structuredClone(audioTimeline(film))
  for (const cue of timeline.cues) {
    cue.source = cue.source.replaceAll('{work}', work)
    if (cue.takes)
      for (const [key, file] of Object.entries(cue.takes)) cue.takes[key] = file.replaceAll('{work}', work)
  }
  return { ...film, finish: { ...film.finish, timeline } }
}

/** Project preparation for standalone SDK auditions. The master has its own workspace. */
export async function withAudio<T>(
  film: Film,
  operation: (prepared: Film) => Promise<T> | T,
  options: Options = {}
): Promise<T> {
  const timeline = audioTimeline(film)
  if (!audioInputs(timeline).some((path) => path.includes('{work}'))) return operation(film)
  const spec = film.finish!
  if (!spec.prepare?.length || !spec.inputs) throw Error('Declare prepare and inputs for generated audio')
  const dir = resolve(options.dir ?? '.')
  const base = join(dir, '.web-film')
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(join(base, 'prepare-'))
  try {
    execFileSync(
      process.execPath,
      spec.prepare.map((arg) => arg.replaceAll('{work}', work)),
      { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] }
    )
    return await operation(expandAudio(film, work))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
