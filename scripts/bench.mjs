// Offline measurement. Use a separate object store for each cold run.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { CacheStore, render } from '../dist/index.js'

const text = { type: 'string' }
const { values: v } = parseArgs({
  options: {
    config: text,
    variant: text,
    quality: text,
    shot: text,
    from: text,
    to: text,
    encoder: text,
    repeats: text,
    seconds: text,
    batch: text,
    workers: text,
    'reload-page': { type: 'boolean' },
  },
})
const config = resolve(v.config ?? 'examples/clock/web-film.config.mjs')
const dir = dirname(config)
const quality = v.quality ?? 'preview'
const factory = (await import(pathToFileURL(config).href)).default
const film = await factory({ quality, variant: v.variant })
const repeats = Number(v.repeats ?? 3)
if (!Number.isSafeInteger(repeats) || repeats < 1) throw Error('Expected a positive repeat count')
const number = (n) => (n === undefined ? undefined : Number(n))
const job = { shot: v.shot, from: number(v.from), to: number(v.to) }
const root = join(dir, '.web-film')
mkdirSync(root, { recursive: true })
process.env.SEEK2MP4_GPU_RASTER ??= '0'
const groups = []
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
for (const seconds of (v.seconds ?? '1,2,4').split(',').map(Number)) {
  const runs = []
  for (let i = 0; i < repeats; i++) {
    const base = mkdtempSync(join(root, 'bench-'))
    try {
      const options = {
        dir,
        quality,
        segmentSeconds: seconds,
        cache: join(base, 'cache'),
        encoder: v.encoder ?? 'auto',
        workers: number(v.workers),
        batchSize: number(v.batch),
        reloadPage: v['reload-page'],
      }
      const cold = await render(film, { ...job, output: join(base, 'cold.mp4'), incremental: true }, options)
      const warm = await render(film, { ...job, output: join(base, 'warm.mp4'), incremental: true }, options)
      if (cold.fallback || warm.encodedFrames !== 0) throw Error('Incomplete warm reuse')
      const info = new CacheStore(options.cache)
      let stats
      try {
        stats = info.stats()
      } finally {
        info.close()
      }
      const keys = execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'packet=flags',
          '-of',
          'csv=p=0',
          cold.output,
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
        }
      )
        .split('\n')
        .filter((line) => line.startsWith('K')).length
      runs.push({
        frames: cold.outputFrames,
        encoded: cold.encodedFrames,
        warmEncoded: warm.encodedFrames,
        coldMs: cold.elapsedMs,
        warmMs: warm.elapsedMs,
        keys,
        objects: stats.objects,
        bytes: statSync(cold.output).size,
        cacheBytes: stats.bytes,
        encoder: cold.runs[0].encoder,
        controllerMaxRssKiB: process.resourceUsage().maxRSS,
        setupMs: cold.runs.reduce((n, r) => n + r.setupMs, 0),
        ...cold.timings,
      })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }
  const medians = Object.fromEntries(
    [
      'coldMs',
      'warmMs',
      'setupMs',
      'captureMs',
      'cacheMs',
      'assemblyMs',
      'validationMs',
      'bytes',
      'cacheBytes',
      'keys',
    ].map((k) => [k, median(runs.map((r) => r[k]))])
  )
  groups.push({ seconds, medians, runs })
}
console.log(
  JSON.stringify(
    { name: film.name, width: film.width, height: film.height, fps: film.fps, quality, job, groups },
    null,
    2
  )
)
