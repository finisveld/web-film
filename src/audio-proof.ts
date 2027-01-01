import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { audioComparison } from './audio-ab.js'
import { audioProtection, audioRate, inspectAudio, mixAudio, writeAudioOutput } from './audio.js'
import type { AudioOverrides } from './audio-plan.js'
import { diffAudio } from './audio-diff.js'
import { inspectMaster } from './finish.js'
import { select, type Film, type Selection } from './plan.js'
import type { Options } from './profile.js'
import { protectOutput, render } from './render.js'

export type AudioProofJob = AudioOverrides &
  Selection & {
    output: string
    target?: string
    compare?: boolean
    incremental?: boolean
    signal?: AbortSignal
  }

export function selectedAudio(plan: ReturnType<typeof inspectAudio>, id: string) {
  const match = plan.cues.filter((c) => c.id === id || c.bus === id || c.group === id)
  if (!match.length) throw Error('No audio cues matching ' + id)
  return match
}

export async function proofAudio(film: Film, job: AudioProofJob, options: Options = {}) {
  const output = resolve(job.output)
  const ext = job.compare ? '.html' : '.mp4'
  if (extname(output).toLowerCase() !== ext) throw Error('Expected ' + ext + ' proof')
  const dir = resolve(options.dir ?? '.')
  const { mute, solo, takes, signal, incremental } = job
  signal?.throwIfAborted()
  const plan = inspectAudio(film, { mute, solo, takes }, options)
  protectOutput(output, audioProtection(film, dir))
  let range
  if (job.target !== undefined) {
    if (job.shot !== undefined || job.from !== undefined || job.to !== undefined)
      throw Error('Use a cue target or a picture selection')
    const clips = selectedAudio(plan, job.target)
    const from = Math.floor((Math.min(...clips.map((c) => c.start)) * film.fps) / audioRate)
    const to = Math.min(
      film.frameCount,
      Math.ceil((Math.max(...clips.map((c) => c.end)) * film.fps) / audioRate)
    )
    range = select(film, { from, to, handles: job.handles })
  } else range = select(film, job)
  const { start: from, end: to } = range
  if (job.compare && to - from > 120 * film.fps)
    throw Error('Choose at most 120 seconds for the embedded comparison')
  mkdirSync(dirname(output), { recursive: true })
  const work = mkdtempSync(join(dirname(output), '.web-film-audio-'))
  try {
    const selection = { from, to, signal, incremental }
    const mix = mixAudio(film, { ...selection, mute, solo, takes, output: join(work, 'edit.wav') }, options)
    const original = job.compare
      ? mixAudio(film, { ...selection, output: join(work, 'original.wav') }, options)
      : undefined
    const diff = original && diffAudio(original.snapshot, mix.snapshot)
    if (
      diff &&
      !diff.ranges.some(
        (span) => span.start < (to * audioRate) / film.fps && span.end > (from * audioRate) / film.fps
      )
    )
      throw Error('No audible edit selected in the comparison range')
    const outputVideo = join(work, 'picture.mp4')
    const picture = await render(film, { ...selection, output: outputVideo, deferReview: true }, options)
    signal?.throwIfAborted()
    const current = inspectAudio(film, { mute, solo, takes }, options)
    if (
      JSON.stringify(current.snapshot) !== JSON.stringify(mix.snapshot) ||
      (original &&
        JSON.stringify(inspectAudio(film, {}, options).snapshot) !== JSON.stringify(original.snapshot))
    )
      throw Error('Audio changed during proof')
    if (original) {
      if (statSync(outputVideo).size > 200 * 1024 * 1024)
        throw Error('Use a shorter comparison or preview resolution')
      const title = [film.name, job.target ?? job.shot, from + '–' + to].filter(Boolean).join(' / ')
      const html = audioComparison(
        readFileSync(outputVideo),
        readFileSync(original.output),
        readFileSync(mix.output),
        title
      )
      writeAudioOutput(output, Buffer.from(html))
    } else {
      const candidate = join(work, 'proof.mp4')
      execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-nostdin',
          '-xerror',
          '-i',
          outputVideo,
          '-i',
          mix.output,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '320k',
          '-movflags',
          '+faststart',
          candidate,
        ],
        { windowsHide: true }
      )
      inspectMaster(candidate, { ...film, frameCount: to - from }, { audio: mix.output })
      renameSync(candidate, output)
    }
    return {
      output,
      from,
      to,
      encodedFrames: picture.encodedFrames,
      cachedFrames: picture.cachedFrames,
      cachedBlocks: mix.cachedBlocks,
      mixedBlocks: mix.mixedBlocks,
      diff,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
