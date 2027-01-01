#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { openSession, plan, type Film, type Job, type Options, type Selection } from './index.js'

const help = `web-film <command> [options]

  setup                        Check the Electron runtime, GPU and encoder
  plan                         List shots and whole blocks eligible for reuse
  frame [shot] --at <seconds>  Decode one pose to PNG
  render                       Write a silent MP4
  verify                       Compare against a fresh dense render, fail on differences
  batch --jobs <file.json>     Run sequential jobs in a warm session

  -c, --config <path>          Trusted .mjs or .json file (default web-film.config.mjs)
  -o, --output <path>          Destination relative to the current directory
  --variant <name>             Edition passed to the config factory
  --shot <id>                  Select a shot by ID
  --from <n> --to <n>          Half-open frame range relative to the selection
  --handles <n>                Extra frames on either side
  --quality preview|master     Config profile (default master)
  --workers <n>                Parallel workers (default 2)
  --segment-seconds <n>        Positive whole seconds per block (default 2)
  --encoder auto|x264|nvenc    Encoder (default auto)
  --preset fast|balanced|quality
  --raster cpu|gpu|auto         Chromium rasterization (default cpu for repeatable text)
  --qp <n>                     Hardware quantizer (default 11)
  --profile <id>               Additional cache partition
  --incremental                Cache independent blocks using declared input files
  --dense                      Disable hold reuse and the cache
  --check                      On mismatch deliver the full dense render
  --json                       Machine-readable output`

const str = { type: 'string' } as const
const flag = { type: 'boolean' } as const
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      config: { ...str, short: 'c' },
      output: { ...str, short: 'o' },
      help: { ...flag, short: 'h' },
      shot: str,
      from: str,
      to: str,
      handles: str,
      at: str,
      variant: str,
      quality: str,
      workers: str,
      'segment-seconds': str,
      encoder: str,
      raster: str,
      preset: str,
      qp: str,
      profile: str,
      jobs: str,
      incremental: flag,
      dense: flag,
      check: flag,
      json: flag,
    },
  })
}
function number(value?: string) {
  if (value === undefined) return
  if (!value.trim() || !Number.isFinite(Number(value))) throw Error('Expected a number')
  return Number(value)
}

async function main() {
  const { values: v, positionals: args } = parse()
  const [command, shot] = args
  if (!command || v.help) {
    console.log(help)
    return
  }
  if (!['plan', 'setup', 'frame', 'render', 'verify', 'batch'].includes(command))
    throw Error('Unknown command. Try --help')
  if (args.length > 1 && (command !== 'frame' || args.length > 2 || v.shot))
    throw Error('Unexpected positional argument')
  if (command === 'setup') {
    const cli = join(dirname(fileURLToPath(import.meta.resolve('seek2mp4'))), 'cli.js')
    execFileSync(process.execPath, [cli, 'setup', ...(v.json ? ['--json'] : [])], {
      stdio: 'inherit',
      windowsHide: true,
    })
    return
  }
  if (v.raster === 'auto') delete process.env.SEEK2MP4_GPU_RASTER
  else if (v.raster === 'gpu') process.env.SEEK2MP4_GPU_RASTER = '1'
  else if (v.raster === 'cpu') process.env.SEEK2MP4_GPU_RASTER = '0'
  else if (v.raster !== undefined) throw Error('Choose cpu, gpu or auto for rasterization')
  else process.env.SEEK2MP4_GPU_RASTER ??= '0'
  const config = resolve(v.config ?? 'web-film.config.mjs')
  const dir = dirname(config)
  const quality = v.quality ?? 'master'
  if (quality !== 'preview' && quality !== 'master') throw Error('Choose preview or master')
  const factory = config.endsWith('.json')
    ? JSON.parse(readFileSync(config, 'utf8'))
    : (await import(pathToFileURL(config).href)).default
  const film: Film = typeof factory === 'function' ? await factory({ quality, variant: v.variant }) : factory
  if (!film || typeof film !== 'object') throw Error('Expected a film configuration')
  const opts: Options = {
    dir,
    quality,
    workers: number(v.workers),
    segmentSeconds: number(v['segment-seconds']),
    encoder: v.encoder as Options['encoder'],
    preset: v.preset as Options['preset'],
    qp: number(v.qp),
    profile: v.profile,
  }
  const selection: Selection = {
    shot: v.shot ?? shot,
    from: number(v.from),
    to: number(v.to),
    handles: number(v.handles),
  }
  if (command === 'frame') {
    if (v.from || v.to || v.handles) throw Error('Use --at with frame')
    const seconds = number(v.at) ?? 0
    if (seconds < 0) throw Error('Negative frame time')
    selection.from = Math.floor(seconds * film.fps + 1e-9)
    selection.to = selection.from + 1
  } else if (v.at) throw Error('--at applies only to frame')
  if (v.dense && command === 'verify') throw Error('Verify needs an optimized candidate')
  if (v.dense && v.incremental) throw Error('Choose either --dense or --incremental')
  const p = plan(film, selection, opts.segmentSeconds, v.dense)
  if (command === 'plan') {
    const shots = (film.shots ?? [])
      .filter((s) => s.start < p.end && s.end > p.start)
      .map((s) => {
        const repeated = p.blocks
          .filter((b) => b.source !== b.start && b.shots.includes(s.id))
          .reduce((n, b) => n + b.end - b.start, 0)
        return { id: s.id, start: s.start, end: s.end, repeated }
      })
    if (v.json)
      console.log(JSON.stringify({ ...p, shots, fps: film.fps, width: film.width, height: film.height }))
    else {
      console.log(
        `${film.width}x${film.height} at ${film.fps} fps. ${p.outputFrames} frames, ${p.uniqueFrames} to render, ${p.repeatedFrames} repeated.`
      )
      for (const s of shots) console.log(`${s.id}  [${s.start}, ${s.end})  ${s.repeated} reusable frames`)
    }
    return
  }
  const id = [film.name ?? 'film', v.variant, quality, selection.shot, p.start, p.end, command]
    .filter((x) => x !== undefined)
    .join('-')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
  const output = v.output ?? join('.web-film', id + (command === 'frame' ? '.png' : '.mp4'))
  let jobs: Job[] = [{ ...selection, output }]
  if (command === 'batch') {
    if (!v.jobs || v.output || v.shot || v.from || v.to || v.handles)
      throw Error('Use --jobs with per-job selections and output paths')
    jobs = JSON.parse(readFileSync(v.jobs, 'utf8'))
    if (!Array.isArray(jobs) || !jobs.length) throw Error('Expected a nonempty array of jobs')
  } else if (v.jobs) throw Error('Use batch for --jobs')
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  const session = openSession(film, opts)
  try {
    const results = []
    for (const job of jobs) {
      if (!job || typeof job.output !== 'string' || !job.output) throw Error('Each job needs an output')
      const result = await session.render({
        ...job,
        signal: controller.signal,
        incremental: v.incremental ?? job.incremental,
        dense: v.dense ?? job.dense,
        check: command === 'verify' || v.check || job.check,
      })
      results.push(result)
      if (command === 'verify' && !result.comparison?.exact) process.exitCode = 1
      if (!v.json) {
        console.log(`${result.output}  ${result.outputFrames} frames in ${result.elapsedMs} ms`)
        console.log(
          `${result.encodedFrames} encoded including checks, ${result.repeatedFrames} planned repeats, ${result.cachedFrames} cache hits`
        )
        if (result.comparison) console.log(`${result.comparison.different} decoded frames differ`)
        if (result.fallback) console.warn(result.fallback)
      }
    }
    if (v.json) console.log(JSON.stringify(command === 'batch' ? results : results[0]))
  } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
    await session.close()
  }
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(process.argv.includes('--json') ? JSON.stringify({ error: message }) : message)
  process.exitCode = 1
})
