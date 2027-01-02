#!/usr/bin/env node
import { execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { withAudio } from './audio.js'
import { audioCommand } from './audio-cli.js'
import { manageCache } from './cache-cli.js'
import {
  init,
  contract,
  validateBatch,
  frames,
  summarize,
  analyze,
  master,
  proof,
  warm,
  serveStudio,
  integer,
  openSession,
  plan,
  type Film,
  type Job,
  type Options,
  type Selection,
  type StudioConfig,
} from './index.js'

const help = `web-film <command> [options]

  audio list|inspect [id]     List the timeline or inspect a cue, group or bus
  audio mix|solo|mute [id]    Write a WAV audition without changing the source
  audio proof|ab [id]         Write a synced MP4 or a switchable offline A/B comparison
  audio diff                  Compare overrides or a snapshot saved by audio list -o
  --solo id --mute id         Repeatable audition selectors for audio commands
  --take id=name              Select a named alternative for a cue
  --against snapshot.json     Saved baseline for audio diff
  init <folder> [--package path]  Pin the running version or a local .tgz
  schema                       Print the automation contract and batch JSON Schema
  status [shot]                Summarize changes without per-block output
  warm <shot> | --changed      Fill the cache without assembling a movie or advancing proof history
  frames [shot] --frames 0,9   Extract exact frame PNGs in one session
  cache stats|configure        See usage or set --cache, --max-gib, --target-gib and --min-free-gib
  cache explain [shot]         Explain changes, cached frames and new work
  cache pin|unpin <manifest>   Protect a build from cleanup
  cache prune|verify           Dry run by default. Use --apply to remove objects
  cache recover <manifest>     Rebuild verified action references after index loss
  proof <shot> | --changed     Save a review clip, contact sheet and earlier difference
  master                       Finish picture with the configured project tracks and checks
  dev [shot] --port <n>        Live Studio with chapter and scene navigation
  --capture                    Use the export configuration in dev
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
  --frame <n>                  Exact frame for frame (alternative to --at seconds)
  --handles <n>                Extra frames on either side
  --quality preview|master     Config profile (default master)
  --workers <n>                Override project workers. Browser 1–32, Canvas 1–8
  --segment-seconds <n>        Positive whole seconds per block (default 2)
  --encoder auto|x264|nvenc    Encoder (default auto)
  --preset fast|balanced|quality
  --raster cpu|gpu|auto         Chromium rasterization (default cpu for repeatable text)
  --qp <n>                     Hardware quantizer (default 11)
  --profile <id>               Additional cache partition
  --incremental | --no-cache   Declared films cache by default
  --cache <directory>          Machine-local storage override
  --reload-page                Reload the complete capture page between batches
  --batch-size <n>             Checkpoint every n blocks or fewer (browser 32, Canvas 64)
  --changes                    Include cache status and affected inputs in a plan
  --limit <n>                  Maximum shots for status (12), proof or warm (3)
  --dense                      Disable hold reuse and the cache
  --check                      On mismatch deliver the full dense render
  --json                       Machine-readable output`

const str = { type: 'string' } as const
const flag = { type: 'boolean' } as const
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      mute: { ...str, multiple: true },
      solo: { ...str, multiple: true },
      take: { ...str, multiple: true },
      against: str,
      config: { ...str, short: 'c' },
      output: { ...str, short: 'o' },
      help: { ...flag, short: 'h' },
      shot: str,
      from: str,
      to: str,
      handles: str,
      at: str,
      package: str,
      frame: str,
      frames: str,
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
      'no-cache': flag,
      changes: flag,
      changed: flag,
      limit: str,
      cache: str,
      'max-gib': str,
      'target-gib': str,
      'min-free-gib': str,
      'batch-size': str,
      'reload-page': flag,
      port: str,
      capture: flag,
      apply: flag,
      'dry-run': flag,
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

// Each review reloads the saved project in a fresh process. The browser may
// select a time range only. Config, variant and destination belong to the CLI.
function renderReview(config: string, variant?: string) {
  return async (from: number, to: number, signal: AbortSignal) => {
    signal.throwIfAborted()
    const dir = dirname(config)
    const output = join(dir, '.web-film', 'reviews', from + '-' + to + '-' + randomUUID() + '.mp4')
    const child = fork(
      new URL('./cli.js', import.meta.url),
      [
        'render',
        '--config',
        config,
        '--quality',
        'preview',
        ...(variant ? ['--variant', variant] : []),
        '--from',
        String(from),
        '--to',
        String(to),
        '--output',
        output,
      ],
      {
        cwd: dir,
        env: { ...process.env, NODE_ENV: 'production', WEB_FILM_REVIEW: '1' },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: [],
        windowsHide: true,
      }
    )
    let message = ''
    child.stderr!.setEncoding('utf8').on('data', (chunk) => {
      message = (message + chunk).slice(-4096)
    })
    let timeout: NodeJS.Timeout | undefined
    const cancel = () => {
      if (child.connected) child.disconnect()
      timeout = setTimeout(() => child.kill(), 10000)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const [code] = await once(child, 'close')
      signal.throwIfAborted()
      if (code !== 0) throw Error(message.trim() || 'Review render failed')
      return output
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
    }
  }
}

async function main() {
  const { values: v, positionals: args } = parse()
  let [command, shot, idArg] = args
  if (!v.help) {
    if (command !== 'audio' && (v.mute || v.solo || v.take || v.against))
      throw Error('Audio selectors require audio')
    if (v.changed && command !== 'proof' && command !== 'warm')
      throw Error('Use --changed with proof or warm')
    if (v.changes && command !== 'plan' && command !== 'status') throw Error('Use --changes with plan')
    if (v.limit !== undefined && !['proof', 'warm', 'status'].includes(command ?? ''))
      throw Error('Use --limit with proof, warm or status')
    if (v.jobs && command !== 'batch') throw Error('Use --jobs with batch')
    if (v.package && command !== 'init') throw Error('Use --package with init')
    if (v.capture && command !== 'dev') throw Error('Use --capture with dev')
    if (command === 'master' && v.quality === 'preview') throw Error('Master requires production quality')
    if (command === 'frames' && (v.dense || v.check)) throw Error('Use verify to compare a range')
  }
  if (command === 'init' && !v.help) {
    if (idArg) throw Error('Expected one target folder')
    console.log(JSON.stringify(init(shot ?? '', v.package), null, v.json ? 0 : 2))
    return
  }
  if (command === 'schema' && !v.help) {
    console.log(JSON.stringify(contract, null, v.json ? 0 : 2))
    return
  }
  const compact = command === 'status'
  if (compact) {
    command = 'plan'
    v.changes = true
  }
  if (command === 'cache' && !v.help) {
    if (shot === 'explain') {
      command = 'plan'
      shot = idArg
      v.changes = true
      args.splice(0, args.length, 'plan', ...(shot ? [shot] : []))
    } else {
      if (v.apply && v['dry-run']) throw Error('Choose --apply or --dry-run')
      const result = manageCache(shot, idArg, {
        directory: v.cache,
        maxGiB: number(v['max-gib']),
        targetGiB: number(v['target-gib']),
        minFreeGiB: number(v['min-free-gib']),
        apply: v.apply,
      })
      console.log(JSON.stringify(result, null, v.json ? 0 : 2))
      if ('damaged' in result && result.damaged.length && !v.apply) process.exitCode = 1
      return
    }
  }
  if (v['no-cache']) {
    if (v.incremental) throw Error('Choose --incremental or --no-cache')
    v.incremental = false
  }
  if (!command || v.help) {
    console.log(help)
    return
  }
  if (
    ![
      'audio',
      'plan',
      'setup',
      'frame',
      'render',
      'verify',
      'batch',
      'proof',
      'master',
      'dev',
      'frames',
      'warm',
    ].includes(command)
  )
    throw Error('Unknown command. Try --help')
  if (
    command !== 'audio' &&
    args.length > 1 &&
    (!['frame', 'plan', 'proof', 'render', 'verify', 'dev', 'frames', 'warm'].includes(command) ||
      args.length > 2 ||
      v.shot)
  )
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
  const controller = new AbortController()
  if (command === 'render' && process.channel && process.env.WEB_FILM_REVIEW === '1') {
    // A disconnect is delivered even on Windows, where SIGTERM cannot run cleanup.
    process.once('disconnect', () => controller.abort())
    process.channel.unref()
  }
  const quality = v.quality ?? (command === 'dev' ? 'preview' : 'master')
  if (quality !== 'preview' && quality !== 'master') throw Error('Choose preview or master')
  const project = config.endsWith('.json')
    ? { default: JSON.parse(readFileSync(config, 'utf8')) }
    : await import(pathToFileURL(config).href)
  function announce(server: Awaited<ReturnType<typeof serveStudio>>, start: number, scene?: string) {
    const url = new URL(server.url)
    url.searchParams.set('frame', String(start))
    if (scene) url.searchParams.set('shot', scene)
    console.log(
      v.json
        ? JSON.stringify({ url: url.href, start, revision: server.initialRevision, shot: scene })
        : url.href
    )
    process.once('SIGINT', server.close)
    process.once('SIGTERM', server.close)
  }
  // The live page owns its clock. Do not run a capture build, browser survey
  // or an encoder probe before opening an interactive project.
  if (command === 'dev' && !v.capture && typeof project.studio === 'function') {
    if (
      v.frame !== undefined ||
      v.at !== undefined ||
      v.frames !== undefined ||
      v.handles !== undefined ||
      v.to !== undefined
    )
      throw Error('Use dev [shot] --from <frame> for a live starting position')
    const port = integer(number(v.port) ?? 0, 'port', 0, 65535)
    const start = integer(number(v.from) ?? 0, 'from', 0)
    const input: StudioConfig = await project.studio({ dir, variant: v.variant, quality })
    const server = await serveStudio(input, {
      dir,
      variant: v.variant,
      quality,
      port,
      render: project.default ? renderReview(config, v.variant) : undefined,
    })
    announce(server, start, v.shot ?? shot)
    return
  }
  const factory = project.default
  const film: Film =
    typeof factory === 'function'
      ? await factory({ quality, variant: v.variant, ...(command === 'audio' ? { audio: true } : {}) })
      : factory
  if (!film || typeof film !== 'object') throw Error('Expected a film configuration')
  const opts: Options = {
    dir,
    quality,
    cache: v.cache,
    reloadPage: v['reload-page'],
    batchSize: number(v['batch-size']),
    workers: number(v.workers),
    segmentSeconds: number(v['segment-seconds']),
    encoder: v.encoder as Options['encoder'],
    preset: v.preset as Options['preset'],
    qp: number(v.qp),
    profile: v.profile,
  }
  if (command === 'audio') {
    if (v.frame || v.at || v.frames || v.check || v.dense) throw Error('Use --from and --to for audio ranges')
    const result = await withAudio(
      film,
      (prepared) =>
        audioCommand(
          prepared,
          args.slice(1),
          { ...v, from: number(v.from), to: number(v.to), handles: number(v.handles) },
          opts
        ),
      opts
    )
    console.log(JSON.stringify(result, null, v.json ? 0 : 2))
    return
  }
  const selection: Selection = {
    shot: v.shot ?? shot,
    from: number(v.from),
    to: number(v.to),
    handles: number(v.handles),
  }
  if (command === 'frame') {
    if (v.from || v.to || v.handles) throw Error('Use --at with frame')
    if (v.frame !== undefined && v.at !== undefined) throw Error('Choose --frame or --at')
    const seconds = number(v.at) ?? 0
    if (seconds < 0) throw Error('Negative frame time')
    selection.from = number(v.frame) ?? Math.floor(seconds * film.fps + 1e-9)
    selection.to = selection.from + 1
  } else if (v.at !== undefined || v.frame !== undefined) throw Error('--at and --frame apply only to frame')
  if (v.frames !== undefined && command !== 'frames') throw Error('Use --frames with frames')
  if (command === 'frames') {
    if (!v.frames || v.from || v.to || v.handles)
      throw Error('Use frames --frames 0,10,20 with optional shot')
    const result = await frames(
      film,
      {
        shot: selection.shot,
        folder: v.output ?? '.web-film/frames',
        frames: v.frames.split(',').map((value) => number(value)!),
        incremental: v.incremental,
      },
      opts
    )
    console.log(JSON.stringify(result, null, v.json ? 0 : 2))
    return
  }
  if (v.dense && command === 'verify') throw Error('Verify needs an optimized candidate')
  if (v.dense && v.incremental) throw Error('Choose either --dense or --incremental')
  const p = plan(film, selection, opts.segmentSeconds, v.dense)
  if (command === 'dev') {
    const server = await serveStudio(film, {
      ...opts,
      variant: v.variant,
      port: number(v.port),
      render: renderReview(config, v.variant),
    })
    announce(server, p.start)
    return
  }
  if (command === 'plan' && v.changes) {
    const data = analyze(film, selection, opts, v)
    if (v.json) console.log(JSON.stringify(compact ? summarize(data, number(v.limit)) : data))
    else {
      const eta =
        data.estimate.captureMs === null ? 'unknown' : Math.ceil(data.estimate.captureMs / 1000) + 's'
      console.log(
        data.newFrames +
          ' to encode, ' +
          data.cachedFrames +
          ' cached, ' +
          data.repeatedFrames +
          ' still, ' +
          data.duplicateFrames +
          ' duplicate. Estimated capture ' +
          eta +
          ' (' +
          data.estimate.confidence +
          ' confidence).'
      )
      for (const s of data.shots.filter((s) => !compact || s.changed || s.encode))
        console.log(
          s.id +
            ' [' +
            s.start +
            ', ' +
            s.end +
            ') ' +
            s.encode +
            ' new, ' +
            s.cached +
            ' cached, ' +
            (s.reasons.join(', ') || 'unchanged')
        )
    }
    return
  }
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
    jobs = validateBatch(film, JSON.parse(readFileSync(v.jobs, 'utf8')))
  } else if (v.jobs) throw Error('Use batch for --jobs')
  const abort = () => controller.abort()
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  if (command === 'proof' || command === 'master' || command === 'warm') {
    try {
      if (v.dense) throw Error('Use render for dense reference work')
      if (command === 'warm') {
        if (v.output || v.from || v.to || v.handles || v.check || v['no-cache'])
          throw Error('Warm accepts complete shots without output or comparison flags')
        const result = await warm(
          film,
          { shot: selection.shot, changed: v.changed, limit: number(v.limit), signal: controller.signal },
          opts
        )
        console.log(JSON.stringify(result, null, v.json ? 0 : 2))
        return
      }
      if (command === 'master' && (v.shot || v.from || v.to || v.handles))
        throw Error('Master needs a complete edition')
      const result =
        command === 'master'
          ? await master(
              film,
              { output, check: v.check, incremental: v.incremental, signal: controller.signal },
              opts
            )
          : await proof(
              film,
              {
                ...selection,
                folder: v.output,
                changed: v.changed,
                limit: number(v.limit),
                check: v.check,
                incremental: v.incremental,
                signal: controller.signal,
              },
              opts
            )
      console.log(JSON.stringify(result, null, v.json ? 0 : 2))
      return
    } finally {
      process.off('SIGINT', abort)
      process.off('SIGTERM', abort)
    }
  }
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
  console.error(
    process.argv.includes('--json')
      ? JSON.stringify({
          schemaVersion: 1,
          error: message,
          command: process.argv[2],
          code: (error as NodeJS.ErrnoException)?.code ?? 'WEB_FILM_ERROR',
        })
      : message
  )
  process.exitCode = 1
})
