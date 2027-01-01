import { existsSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileDigest } from './cache.js'

const scene = String.raw`
/** @param {import('@finisveld/web-film/runtime').SceneSample & {
 * canvas: HTMLCanvasElement, width: number, height: number, data: { caption: string }
 * }} sample */
export function draw({ canvas, width, height, time, data }) {
  const ctx = canvas.getContext('2d')
  const t = Math.max(0, Math.min(1, (time - 4) / 2))
  const phase = t * t * (3 - 2 * t)
  ctx.fillStyle = '#0b1722'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#eef0db'
  ctx.font = 'bold ' + width / 14 + 'px Georgia, serif'
  ctx.textAlign = 'left'
  ctx.fillText(data.caption, width * 0.09, height * 0.5)
  ctx.fillStyle = '#ffb14b'
  ctx.fillRect(width * 0.09, height * 0.6, width * (0.1 + phase * 0.72), height / 130)
}
`

const project = `import { fileURLToPath } from 'node:url'
import { clip, compileProject, defineScene } from '@finisveld/web-film'

export default function film({ quality = 'master' } = {}) {
  const width = quality === 'preview' ? 1280 : 3840
  const title = defineScene({
    id: 'title', entry: 'scenes/title.mjs', data: { caption: 'First light' },
    duration: 6, stills: [{ start: 0, end: 4 }]
  })
  return compileProject({
    name: 'First light', width, height: width * 9 / 16, fps: 30, clips: [clip(title)]
  }, fileURLToPath(new URL('.', import.meta.url)))
}
`

function packageVersion(): string {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const exact = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i
  if (typeof version !== 'string' || !exact.test(version))
    throw Error('Expected an exact version in the web-film package.json')
  return version
}

function reviewedArchive(archive: string) {
  if (!archive.endsWith('.tgz') || !statSync(archive).isFile())
    throw Error('Expected a local package archive')
  const sha256 = fileDigest(archive)
  return { sha256, package: 'web-film-' + sha256.slice(0, 16) + '.tgz' }
}

type InitResult = { directory: string; package: string; sha256?: string; next: string[] }

/** Pin the running version or copy a reviewed archive. Never publish or install dependencies. */
export function init(directory: string, archive: string): InitResult & { sha256: string }
export function init(directory: string, archive?: string): InitResult
export function init(directory: string, archive?: string): InitResult {
  if (!directory) throw Error('Use init <new-folder> [--package <reviewed-web-film.tgz>]')
  const target = resolve(directory)
  if (existsSync(target)) throw Error('Choose a new project directory')
  const reviewed = archive === undefined ? undefined : reviewedArchive(archive)
  const dependency = reviewed ? 'file:./vendor/' + reviewed.package : packageVersion()
  mkdirSync(target)
  if (reviewed && archive !== undefined) {
    mkdirSync(join(target, 'vendor'))
    const copy = join(target, 'vendor', reviewed.package)
    copyFileSync(archive, copy)
    if (fileDigest(copy) !== reviewed.sha256) throw Error('Package changed while copying')
  }
  mkdirSync(join(target, 'scenes'))
  const save = (name: string, body: string) =>
    writeFileSync(join(target, name), body.trim() + '\n', { flag: 'wx' })
  save(
    'package.json',
    JSON.stringify(
      {
        name: 'web-film-project',
        private: true,
        type: 'module',
        engines: { node: '>=22.14.0' },
        scripts: { film: 'web-film', test: 'web-film plan --changes --json' },
        devDependencies: { '@finisveld/web-film': dependency, seek2mp4: '0.2.12' },
      },
      null,
      2
    )
  )
  save('.gitignore', 'node_modules/\n.web-film/\n*.mp4\n.env*')
  save('scenes/title.mjs', scene)
  save('web-film.config.mjs', project)
  save(
    'AGENTS.md',
    [
      '# Local film work',
      '',
      'Run npm install once and keep the lockfile. Use npm ci on a clean checkout.',
      'Use npm run --silent film -- schema --json to discover the command contract.',
      'Plan with status --json. Extract frames by number. Use proof title for a motion review.',
      'Keep the local scene clock deterministic and declare assets, fonts and transition dependencies.',
      'Compare a new hold with verify title --json. Inspect the first moving frame.',
      'Keep private inputs, caches and movies out of Git. Do not publish a screening without approval.',
    ].join('\n')
  )
  return {
    directory: target,
    ...(reviewed ?? { package: dependency }),
    next: ['npm install', 'npm run --silent film -- status --json'],
  }
}
