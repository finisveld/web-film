import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync, existsSync } from 'node:fs'
import { arch, hostname, platform, release, homedir } from 'node:os'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { partitionReader } from './story.js'
import type { Film, Block } from './plan.js'

const require = createRequire(import.meta.url)
const codeDigest = (name: string) => fileDigest(fileURLToPath(new URL(`./${name}.js`, import.meta.url)))
const common = [
  platform(),
  release(),
  arch(),
  hostname(),
  process.version,
  ...['runtime', 'layers', 'media', 'plan', 'cache'].map(codeDigest),
]
const machines = new Map<string, string>()

/** Imported fonts are also ordinary declared files. Include the native font environment. */
function systemFonts() {
  const paths =
    process.platform === 'win32'
      ? [
          join(process.env.WINDIR ?? 'C:/Windows', 'Fonts'),
          join(process.env.LOCALAPPDATA ?? homedir(), 'Microsoft/Windows/Fonts'),
        ]
      : [
          '/Library/Fonts',
          '/System/Library/Fonts',
          join(homedir(), 'Library/Fonts'),
          '/usr/share/fonts',
          '/usr/local/share/fonts',
          join(homedir(), '.fonts'),
          join(homedir(), '.local/share/fonts'),
        ]
  const records: string[] = []
  for (const path of paths)
    if (existsSync(path)) {
      try {
        for (const name of readdirSync(path, { recursive: true, encoding: 'utf8' }).sort()) {
          if (!/\.(?:ttf|woff2?|ttc|otf|otc|dfont)$/i.test(name)) continue
          const s = statSync(join(path, name))
          records.push(path, name, String(s.size), String(s.mtimeMs), String(s.ctimeMs))
        }
      } catch {
        records.push(path, 'unavailable')
      }
    }
  return digest(...records)
}

function machine(native: boolean) {
  const id = native ? 'canvas' : 'browser'
  if (!machines.has(id)) {
    const backend = [codeDigest(id)]
    if (native) backend.push(...['paint-worker', 'paint-pool', 'pipeline'].map(codeDigest))
    if (!native) {
      const path = dirname(fileURLToPath(import.meta.resolve('seek2mp4')))
      backend.push(
        codeDigest('page'),
        fileDigest(join(path, 'index.js')),
        JSON.parse(readFileSync(require.resolve('electron/package.json', { paths: [path] }), 'utf8')).version
      )
    }
    const ffmpeg = execFileSync('ffmpeg', ['-version'], { windowsHide: true, encoding: 'utf8' })
    machines.set(id, digest(...common, ffmpeg, gpuProfile(), systemFonts(), ...backend))
  }
  return machines.get(id)!
}

let gpu: string | undefined
function gpuProfile() {
  if (gpu !== undefined) return gpu
  try {
    gpu = execFileSync('nvidia-smi', ['--query-gpu=name,driver_version', '--format=csv,noheader'], {
      timeout: 3000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    gpu = 'system-default'
  }
  return gpu
}

export function digest(...parts: (Buffer | string)[]) {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(String(Buffer.byteLength(part)) + ':').update(part)
  return hash.digest('hex')
}

export function fileDigest(path: string) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      hash.update(buf.subarray(0, n))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

export function hash(value: unknown) {
  return digest(JSON.stringify(value))
}

// Structured clone preserves values which JSON cache keys would collapse or omit.
function checkData(value: unknown, seen = new Set<object>()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return
  if (typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    const array = Array.isArray(value)
    const keys = Reflect.ownKeys(value)
    if (
      array
        ? Object.getPrototypeOf(value) === Array.prototype &&
          keys.length === value.length + 1 &&
          keys.at(-1) === 'length'
        : Object.getPrototypeOf(value) === Object.prototype
    ) {
      // Hidden toJSON hooks and getters can disagree with structuredClone.
      const length = array ? value.length : keys.length
      for (let i = 0; i < length; i++) {
        const key = keys[i]!
        const property = Object.getOwnPropertyDescriptor(value, key)
        if (
          typeof key !== 'string' ||
          (array && key !== String(i)) ||
          !property?.enumerable ||
          !('value' in property)
        )
          throw Error('Expected plain JSON scene data with enumerable value properties')
        checkData(property.value, seen)
      }
      return
    }
  }
  throw Error('Expected plain JSON scene data without shared references or lossy values')
}

export type Evidence = Record<string, string>
export interface Identity {
  version: number
  full: string
  scope: string
  base: string
  profile: string
  evidence: Evidence
  scenes: Record<string, Evidence>
  shots: Record<string, string>
  positions?: Record<string, [number, number]>
  order?: string[]
  holds?: Record<string, string>
}

/** A revision can only add dependencies. A portable reader always includes its complete HTML. */
export function snapshot(
  film: Film,
  dir: string,
  profile: unknown
): {
  full: string
  identity: Identity
  key: (block: Block) => string
  paths: string[]
  current: () => boolean
} {
  const files = new Map<string, string>()
  const name = (path: string) =>
    film.namespace ? relative(dir, resolve(dir, path)).split(sep).join('/') : resolve(dir, path)
  function add(group: Evidence, input: string) {
    const path = resolve(dir, input)
    if (!files.has(path)) files.set(path, fileDigest(path))
    group['file ' + name(path)] = files.get(path)!
  }
  const {
    shots = [],
    holds = [],
    inputs = [],
    entry,
    adapter,
    name: label,
    finish: _finish,
    previewOnly: _preview,
    encoding: _encoding,
    editions: _editions,
    frameCount,
    namespace,
    compiled,
    guards = [],
    reader,
    tail,
    ...visual
  } = film
  const regions = reader && partitionReader(readFileSync(resolve(dir, entry), 'utf8'), reader)
  const isolated = !!shots[0]?.source
  const environment = () =>
    film.backend === 'canvas'
      ? []
      : Object.entries(process.env)
          .filter(([k]) => k.startsWith('SEEK2MP4_'))
          .sort()
  const options = environment()
  const worker = hash([machine(film.backend === 'canvas'), options, profile])
  const scope = hash([
    namespace ?? resolve(dir),
    label ?? name(entry),
    film.width,
    film.height,
    film.fps,
    (profile as { quality?: string })?.quality,
  ])
  const evidence: Evidence = {
    project: hash(namespace ?? resolve(dir)),
    host: hash([reader ? 'measured' : name(entry), adapter && name(adapter), isolated ? null : frameCount]),
    'render profile': worker,
  }
  for (const [key, value] of Object.entries(visual)) if (value !== undefined) evidence[key] = hash(value)
  if (regions) {
    files.set(resolve(dir, entry), reader!.source)
    evidence['reader shell'] = regions.shell
    evidence['measured layout'] = hash(reader!.layout)
  } else add(evidence, entry)
  for (const input of [...(adapter ? [adapter] : []), ...inputs]) add(evidence, input)
  const base = hash(evidence)
  const scenes: Record<string, Evidence> = Object.create(null)
  const revisions: Record<string, string> = Object.create(null)
  const index = new Map<string, number>()
  shots.forEach((shot, i) => {
    index.set(shot.id, i)
    const { source, inputs = [], ...rest } = shot
    const deps: Evidence = (scenes[shot.id] = Object.create(null))
    if (regions?.locals.has(shot.id)) deps['reader content'] = hash(regions.locals.get(shot.id))
    if (source) {
      const { entry, data, ...clock } = source
      deps['local clock'] = hash([clock, name(entry)])
      if (data !== undefined) checkData(data)
      if (source.dependencies) checkData(source.dependencies)
      deps['scene data'] = hash([data !== undefined, data, shot.revision])
      add(deps, entry)
    } else deps['shot clock or revision'] = hash(rest)
    for (const file of inputs) add(deps, file)
    revisions[shot.id] = hash(deps)
  })
  for (const file of guards) {
    const path = resolve(dir, file)
    if (!files.has(path)) files.set(path, fileDigest(path))
  }
  for (const [file, expected] of Object.entries(compiled ?? {}))
    if (files.get(resolve(dir, file)) !== expected)
      throw Error('Compiled inputs changed. Rebuild the project before rendering.')
  const reference = tail && snapshot(tail.reference, dir, profile)
  if (reference && tail) {
    for (const shot of shots)
      if (shot.start >= tail.start) {
        scenes[shot.id] = { ...reference.identity.scenes[shot.id], 'source reader': reference.identity.base }
        revisions[shot.id] = hash(scenes[shot.id])
      }
  }
  const content = hash([
    base,
    reader?.source,
    reference?.full,
    tail?.start,
    frameCount,
    shots.map((s) => [s.id, s.start, s.end, revisions[s.id]]),
  ])
  const full = hash([content, holds])
  const positions = Object.fromEntries(shots.map((s) => [s.id, [s.start, s.end] as [number, number]]))
  const holdEvidence = Object.fromEntries(
    shots.map((s) => [
      s.id,
      hash(
        holds
          .filter((h) => h.start < s.end && h.end > s.start)
          .map((h) => [Math.max(h.start, s.start) - s.start, Math.min(s.end, h.end) - s.start])
      ),
    ])
  )
  const identity: Identity = {
    positions,
    order: shots.map((s) => s.id),
    holds: holdEvidence,
    version: 2,
    full,
    scope,
    base,
    profile: worker,
    evidence,
    scenes,
    shots: revisions,
  }
  function key(block: Block) {
    if (block.origin !== undefined)
      block = {
        ...block,
        start: block.origin,
        end: block.origin + block.end - block.start,
        origin: undefined,
      }
    if (reference && tail && block.start >= tail.start) {
      const d = tail.from - tail.start
      return reference.key({ ...block, start: block.start + d, end: block.end + d, source: block.source + d })
    }
    const i = index.get(block.shots[0]!)
    const length = block.end - block.start
    if (i === undefined) return hash([content, block.start, length, block.hold])
    const shot = shots[i]!
    if (shot.source) return hash([base, revisions[shot.id], block.start - shot.start, length, block.hold])
    const neighbors = shots.slice(Math.max(i - 1, 0), i + 2).map((s) => revisions[s.id])
    return hash([base, block.start, length, neighbors, block.hold])
  }
  // The session owns a frozen copy of the timeline. Rehash its actual inputs on disk without
  // reparsing an entire portable and recomputing every scene identity at each checkpoint.
  const current = () =>
    JSON.stringify(environment()) === JSON.stringify(options) &&
    [...files].every(([path, expected]) => fileDigest(path) === expected) &&
    (!reference || reference.current())
  return { full, identity, key, current, paths: [...new Set([...files.keys(), ...(reference?.paths ?? [])])] }
}

export function changes(previous: Identity | undefined, now: Identity, id: string, isolated: boolean) {
  if (!previous) return ['first build']
  const reasons: string[] = []
  function diff(before: Evidence, after: Evidence) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
      if (before[k] !== after[k]) reasons.push(k)
  }
  diff(previous.evidence, now.evidence)
  if (!Object.hasOwn(previous.shots, id)) reasons.push('new shot')
  else {
    diff(previous.scenes[id]!, now.scenes[id]!)
    if (previous.holds?.[id] !== now.holds?.[id]) reasons.push('hold ranges')
    if (isolated && previous.positions?.[id]?.join() !== now.positions?.[id]?.join())
      reasons.push('placement')
    if (!isolated) {
      const keys = now.order ?? Object.keys(now.shots)
      const i = keys.indexOf(id)
      const before = previous.order ?? Object.keys(previous.shots)
      const j = before.indexOf(id)
      if (before[j - 1] !== keys[i - 1] || before[j + 1] !== keys[i + 1]) reasons.push('neighbor order')
      for (const k of [keys[i - 1], keys[i + 1]])
        if (k && previous.shots[k] !== now.shots[k]) reasons.push('neighbor ' + k)
    }
  }
  return reasons
}
