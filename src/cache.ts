import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { arch, hostname, platform, release } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import type { Film, Block } from './plan.js'
import { payload, type Piece } from './media.js'

const require = createRequire(import.meta.url)
const backend = dirname(fileURLToPath(import.meta.resolve('seek2mp4')))
const runtime = [
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  fileDigest(fileURLToPath(new URL('./page.js', import.meta.url))),
  platform(),
  release(),
  arch(),
  hostname(),
  process.version,
  JSON.parse(readFileSync(join(backend, '../package.json'), 'utf8')).version,
  JSON.parse(readFileSync(require.resolve('electron/package.json', { paths: [backend] }), 'utf8')).version,
]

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

function fileDigest(path: string) {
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

/** A revision augments file dependencies. It can never override the actual HTML. */
export function snapshot(film: Film, dir: string, profile: unknown) {
  const files = new Map<string, string>()
  function file(name: string) {
    const path = resolve(dir, name)
    if (!files.has(path)) files.set(path, fileDigest(path))
    return [path, files.get(path)]
  }
  const { shots = [], holds, inputs = [], ...common } = film
  const shared = [file(film.entry), ...(film.adapter ? [file(film.adapter)] : []), ...inputs.map(file)]
  const options = Object.entries(process.env)
    .filter(([key]) => key.startsWith('SEEK2MP4_'))
    .sort()
  const base = digest(JSON.stringify([2, runtime, gpuProfile(), options, common, shared, profile]))
  const revisions = shots.map((s) => digest(JSON.stringify([s, s.inputs?.map(file)])))
  const index = new Map(shots.map((s, i) => [s.id, i]))
  const full = digest(base, JSON.stringify([revisions, holds]))
  function key(block: Block) {
    // Include both sides of a transition, or conservatively invalidate unowned frames.
    const deps = new Set<number>()
    for (const id of block.shots) {
      const i = index.get(id)!
      for (const n of [i - 1, i, i + 1]) if (shots[n]) deps.add(n)
    }
    const inputs = deps.size ? Array.from(deps, (n) => revisions[n]) : [full]
    return digest(base, JSON.stringify([block.start, block.end, inputs]))
  }
  return { full, key, paths: Array.from(files.keys()) }
}

export function cachePath(cache: string, key: string) {
  return join(cache, key.slice(0, 2), key + '.block')
}

export function remember(cache: string, key: string, piece: Piece) {
  const file = cachePath(cache, key)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID()
  const { sps, pps, ...meta } = piece.meta
  const header = JSON.stringify({ ...meta, sps: sps.toString('base64'), pps: pps.toString('base64') })
  const data = payload(piece)
  const prefix = digest(key, header, data) + '\n' + header + '\n'
  try {
    writeFileSync(tmp, Buffer.concat([Buffer.from(prefix), data]), { flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function recall(cache: string, key: string, frames: number): Piece | undefined {
  const file = cachePath(cache, key)
  if (!existsSync(file)) return
  const raw = readFileSync(file)
  const end = raw.indexOf(10, 65)
  if (end < 66 || raw[64] !== 10) return
  const header = raw.toString('utf8', 65, end)
  const data = raw.subarray(end + 1)
  if (digest(key, header, data) !== raw.toString('ascii', 0, 64)) return
  const meta = JSON.parse(header)
  if (meta.sampleSizes.length !== frames || meta.mdatBytes !== data.length) return
  return {
    file,
    offset: end + 1,
    checksum: createHash('sha256').update(data).digest('hex'),
    meta: { ...meta, sps: Buffer.from(meta.sps, 'base64'), pps: Buffer.from(meta.pps, 'base64') },
  }
}
