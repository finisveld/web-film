import { createHash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  statfsSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest, hash, type Identity } from './cache.js'
import { payload, type Piece } from './media.js'
import type { Film } from './plan.js'

// Native profiles share picture across worker counts. Keep old mixed rates
// out of scheduling estimates while preserving existing browser samples.
export function timingProfile(profile: string, backend: Film['backend'], workers: number) {
  return backend === 'canvas' ? hash([profile, workers]) : profile
}

const GiB = 1024 ** 3
export interface Storage {
  directory: string
  maxBytes: number
  targetBytes: number
  minFreeBytes: number
}
export const settingsFile = join(homedir(), '.config', 'web-film', 'config.json')

function limits(storage: Storage) {
  if (
    !storage.directory ||
    ![storage.maxBytes, storage.targetBytes, storage.minFreeBytes].every(
      (n) => Number.isSafeInteger(n) && n >= 0
    ) ||
    storage.targetBytes > storage.maxBytes
  )
    throw Error('Invalid cache directory or storage limits')
  return { ...storage, directory: resolve(storage.directory) }
}
export function storage(directory?: string): Storage {
  const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {}
  return limits({
    maxBytes: 128 * GiB,
    targetBytes: 96 * GiB,
    minFreeBytes: GiB,
    ...settings,
    directory:
      directory ?? process.env.WEB_FILM_CACHE ?? settings.directory ?? join(homedir(), '.cache', 'web-film'),
  })
}
export function configure(settings: Storage) {
  const value = limits(settings)
  atomic(settingsFile, Buffer.from(JSON.stringify(value, null, 2) + '\n'))
  return value
}
function atomic(path: string, data: Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}
function valid(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Expected a SHA-256 identifier')
  return id
}
export function objectPath(dir: string, id: string) {
  return join(dir, 'objects', valid(id).slice(0, 2), id + '.block')
}
function encode(piece: Piece) {
  const { sps, pps, ...meta } = piece.meta
  const head = JSON.stringify({ ...meta, sps: sps.toString('base64'), pps: pps.toString('base64') })
  return Buffer.concat([Buffer.from(head + '\n'), payload(piece)])
}
function read(path: string, id: string, frames?: number): Piece | undefined {
  try {
    const raw = readFileSync(path)
    if (digest(raw) !== id) return
    const end = raw.indexOf(10)
    if (end < 1) return
    const meta = JSON.parse(raw.toString('utf8', 0, end))
    const data = raw.subarray(end + 1)
    if (
      (frames !== undefined && meta.sampleSizes.length !== frames) ||
      meta.mdatBytes !== data.length ||
      meta.sampleSizes.reduce((s: number, n: number) => s + n, 0) !== data.length ||
      meta.syncSamples[0] !== 1
    )
      return
    return {
      file: path,
      offset: end + 1,
      checksum: createHash('sha256').update(data).digest('hex'),
      meta: { ...meta, sps: Buffer.from(meta.sps, 'base64'), pps: Buffer.from(meta.pps, 'base64') },
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      error instanceof SyntaxError ||
      error instanceof TypeError
    )
      return
    throw error
  }
}

type Row = { id: string; bytes: number }
export interface Reference {
  action: string
  object: string
  start: number
  end: number
}
export interface Manifest {
  identity: Identity
  references: Reference[]
  timeline: unknown
  profile: unknown
  verification: 'structural' | 'decoded'
  picture: string
}
type Hit = { piece: Piece; id: string }
const ttl = 120_000
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// During the initial switch to WAL, SQLite can return SQLITE_BUSY immediately
// without invoking its busy handler. Only retry that idempotent operation.
function enterWal(db: DatabaseSync) {
  const deadline = performance.now() + 15_000
  let delay = 8
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  db.exec('PRAGMA busy_timeout=0')
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode=WAL')
      return
    } catch (error) {
      const left = deadline - performance.now()
      const code = (error as { errcode?: number }).errcode
      if (code === undefined || (code & 255) !== 5 || left <= 0) throw error
      Atomics.wait(sleeper, 0, 0, Math.min(left, delay))
      delay = Math.min(delay * 2, 200)
    }
  }
}

/** An open store owns all claims and read leases acquired through it. */
export class CacheStore {
  readonly db: DatabaseSync
  readonly settings: Storage
  private readonly owner = randomUUID()
  private readonly timer: NodeJS.Timeout
  private closed = false
  constructor(options: Storage | string = storage()) {
    this.settings = typeof options === 'string' ? storage(options) : limits(options)
    mkdirSync(this.settings.directory, { recursive: true })
    this.db = new DatabaseSync(join(this.settings.directory, 'index-v2.sqlite'))
    try {
      enterWal(this.db)
      this.db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;')
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY,bytes INTEGER NOT NULL,used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(action TEXT PRIMARY KEY,object TEXT REFERENCES objects(id) ON DELETE CASCADE,frames INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS action_object ON actions(object);
      CREATE TABLE IF NOT EXISTS jobs(owner TEXT PRIMARY KEY,pid INTEGER NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS claims(action TEXT PRIMARY KEY,owner TEXT REFERENCES jobs(owner) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS leases(object TEXT REFERENCES objects(id) ON DELETE CASCADE,owner TEXT REFERENCES jobs(owner) ON DELETE CASCADE,PRIMARY KEY(object,owner));
      CREATE TABLE IF NOT EXISTS manifests(id TEXT PRIMARY KEY,scope TEXT NOT NULL,created INTEGER NOT NULL,pinned INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS last_build ON manifests(scope,created);
      CREATE TABLE IF NOT EXISTS refs(manifest TEXT REFERENCES manifests(id) ON DELETE CASCADE,object TEXT,PRIMARY KEY(manifest,object));
      CREATE INDEX IF NOT EXISTS object_refs ON refs(object);
      CREATE TABLE IF NOT EXISTS reviewed(scope TEXT,shot TEXT,manifest TEXT REFERENCES manifests(id) ON DELETE CASCADE,PRIMARY KEY(scope,shot));
      CREATE TABLE IF NOT EXISTS comparisons(full TEXT,start INTEGER,end INTEGER,manifest TEXT REFERENCES manifests(id) ON DELETE CASCADE,PRIMARY KEY(full,start,end));
      CREATE TABLE IF NOT EXISTS quarantine(full TEXT PRIMARY KEY,reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blocked(action TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS samples(profile TEXT,frames INTEGER,ms INTEGER);
    `)
      this.tx(() => {
        this.sweep()
        this.sql('INSERT INTO jobs VALUES(?,?,?)').run(this.owner, process.pid, Date.now() + ttl)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
    this.timer = setInterval(
      () => this.sql('UPDATE jobs SET expires=? WHERE owner=?').run(Date.now() + ttl, this.owner),
      ttl / 4
    )
    this.timer.unref()
  }
  private sql(sql: string) {
    return this.db.prepare(sql)
  }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  private sweep() {
    for (const job of this.sql('SELECT * FROM jobs').all()) {
      if (!alive(Number(job.pid)) || (Number(job.expires) < Date.now() - ttl * 15 && job.pid !== process.pid))
        this.sql('DELETE FROM jobs WHERE owner=?').run(String(job.owner))
    }
  }
  private lease(id: string) {
    this.sql('INSERT OR IGNORE INTO leases VALUES(?,?)').run(id, this.owner)
    this.sql('UPDATE objects SET used=? WHERE id=?').run(Date.now(), id)
  }
  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    try {
      this.sql('DELETE FROM jobs WHERE owner=?').run(this.owner)
    } finally {
      this.db.close()
    }
  }
  private path(id: string) {
    return objectPath(this.settings.directory, id)
  }
  private manifestPath(id: string) {
    return join(this.settings.directory, 'manifests', valid(id) + '.json')
  }
  private drop(id: string) {
    rmSync(this.path(id), { force: true })
    this.sql('DELETE FROM objects WHERE id=?').run(id)
  }
  claim(action: string) {
    return this.tx(() => {
      this.sweep()
      this.sql('INSERT OR IGNORE INTO claims VALUES(?,?)').run(action, this.owner)
      return this.sql('SELECT owner FROM claims WHERE action=?').get(action)?.owner === this.owner
    })
  }
  release(action: string) {
    this.sql('DELETE FROM claims WHERE action=? AND owner=?').run(action, this.owner)
  }
  blocked(action: string) {
    return !!this.sql('SELECT 1 FROM blocked WHERE action=?').get(action)
  }
  quarantined(full: string) {
    return this.sql('SELECT reason FROM quarantine WHERE full=?').get(full)?.reason as string | undefined
  }
  quarantine(full: string, actions: string[], reason: string) {
    this.tx(() => {
      this.sql('INSERT OR REPLACE INTO quarantine VALUES(?,?)').run(full, reason)
      for (const key of actions) {
        this.sql('DELETE FROM actions WHERE action=?').run(key)
        this.sql('INSERT OR IGNORE INTO blocked VALUES(?)').run(key)
      }
    })
  }
  has(action: string, frames: number) {
    const row = this.sql(
      'SELECT object,bytes FROM actions JOIN objects ON object=id WHERE action=? AND frames=?'
    ).get(action, frames)
    return !!row && statSync(this.path(String(row.object)), { throwIfNoEntry: false })?.size === row.bytes
  }
  lookup(action: string, frames: number): Hit | undefined {
    const id = this.tx(() => {
      const row = this.sql('SELECT object FROM actions WHERE action=? AND frames=?').get(action, frames)
      if (!row) return
      this.lease(String(row.object))
      return String(row.object)
    })
    if (!id) return
    const piece = read(this.path(id), id, frames)
    if (piece) return { piece, id }
    this.tx(() => {
      if (!read(this.path(id), id)) this.drop(id)
    })
    return
  }
  put(action: string, piece: Piece) {
    return this.commitPiece(action, piece).id
  }
  commitPiece(action: string, piece: Piece): Hit {
    const data = encode(piece)
    const id = digest(data)
    const path = this.path(id)
    if (this.blocked(action)) throw Error('Quarantined render action')
    this.ensureSpace(data.length)
    this.tx(() => {
      if (this.blocked(action)) throw Error('Quarantined render action')
      if (!read(path, id)) atomic(path, data)
      this.sql('INSERT OR IGNORE INTO objects VALUES(?,?,?)').run(id, data.length, Date.now())
      this.sql('INSERT OR REPLACE INTO actions VALUES(?,?,?)').run(action, id, piece.meta.sampleSizes.length)
      this.lease(id)
      this.release(action)
    })
    const offset = data.length - piece.meta.mdatBytes
    const checksum = createHash('sha256').update(data.subarray(offset)).digest('hex')
    return { id, piece: { file: path, offset, checksum, meta: piece.meta } }
  }
  manifest(id: string) {
    const file = this.manifestPath(id)
    if (!existsSync(file)) return
    const raw = readFileSync(file)
    if (digest(raw) !== id) return
    return JSON.parse(raw.toString('utf8')) as Manifest
  }
  last(scope: string) {
    const row = this.sql(
      'SELECT id FROM manifests WHERE scope=? ORDER BY created DESC,rowid DESC LIMIT 1'
    ).get(scope)
    return row ? this.manifest(String(row.id)) : undefined
  }
  /** Historical evidence for this exact selection. Rendering still validates current object bytes. */
  decoded(full: string, start: number, end: number) {
    const id = this.sql('SELECT manifest FROM comparisons WHERE full=? AND start=? AND end=?').get(
      full,
      start,
      end
    )?.manifest
    if (!id) return
    const value = this.manifest(String(id))
    if (value?.identity.full === full && value.verification === 'decoded')
      return { id: String(id), picture: value.picture }
  }
  baselines(scope: string) {
    const records = new Map<string, Identity | undefined>()
    const shots = new Map<string, Identity>()
    for (const row of this.sql('SELECT shot,manifest FROM reviewed WHERE scope=?').all(scope)) {
      const id = String(row.manifest)
      if (!records.has(id)) records.set(id, this.manifest(id)?.identity)
      const identity = records.get(id)
      if (identity) shots.set(String(row.shot), identity)
    }
    return shots
  }
  private record(id: string, value: Manifest) {
    const { start, end } = (value.timeline as { start: number; end: number }) ?? {}
    const record = this.sql('INSERT OR REPLACE INTO reviewed VALUES(?,?,?)')
    for (const [shot, [from, to]] of Object.entries(value.identity.positions ?? {}))
      if (start <= from && end >= to) record.run(value.identity.scope, shot, id)
  }
  markDelivered(id: string) {
    const value = this.manifest(id)
    if (!value) throw Error('Missing delivery manifest')
    this.tx(() => this.record(id, value))
  }
  publish(value: Manifest, deliver?: () => void, review = true) {
    const id = hash(value)
    const file = this.manifestPath(id)
    this.tx(() => {
      if (!this.manifest(id)) atomic(file, Buffer.from(JSON.stringify(value)))
      this.sql(
        'INSERT INTO manifests(id,scope,created) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET created=excluded.created'
      ).run(id, value.identity.scope, Date.now())
      if (review) this.record(id, value)
      if (value.verification === 'decoded') {
        const { start, end } = value.timeline as { start: number; end: number }
        this.sql('INSERT OR REPLACE INTO comparisons VALUES(?,?,?,?)').run(
          value.identity.full,
          start,
          end,
          id
        )
      }
      const link = this.sql('INSERT OR IGNORE INTO refs VALUES(?,?)')
      for (const { object } of value.references) link.run(id, valid(object))
      // A locked destination must roll back the baseline, keeping completed blocks reusable.
      deliver?.()
    })
    return { id, file }
  }
  pin(id: string, pin = true) {
    if (!this.sql('UPDATE manifests SET pinned=? WHERE id=?').run(Number(pin), valid(id)).changes)
      throw Error('Unknown build manifest')
    return { id, pinned: pin }
  }
  sample(profile: string, frames: number, ms: number) {
    this.sql('INSERT INTO samples VALUES(?,?,?)').run(profile, frames, ms)
  }
  estimate(profile: string, frames: number) {
    const matches = this.sql(
      'SELECT frames,ms FROM samples WHERE profile=? ORDER BY rowid DESC LIMIT 30'
    ).all(profile)
    const rates = matches.map((r) => Number(r.ms) / Number(r.frames)).sort((a, b) => a - b)
    return {
      captureMs: !frames
        ? 0
        : rates.length
          ? Math.round(rates[Math.floor(rates.length / 2)]! * frames)
          : null,
      confidence: rates.length < 3 ? 'low' : rates.length < 10 ? 'medium' : 'high',
      batches: rates.length,
    }
  }

  private free() {
    const s = statfsSync(this.settings.directory)
    return s.bavail * s.bsize
  }
  stats() {
    const count = (table: string) => Number(this.sql('SELECT COUNT(*) AS n FROM ' + table).get()!.n)
    const bytes = Number(this.sql('SELECT COALESCE(SUM(bytes),0) AS total FROM objects').get()!.total)
    return {
      settings: this.settings,
      bytes,
      freeBytes: this.free(),
      objects: count('objects'),
      actions: count('actions'),
      claims: count('claims'),
      leases: count('leases'),
      manifests: count('manifests'),
      quarantined: count('quarantine'),
      pinned: this.sql('SELECT id FROM manifests WHERE pinned=1')
        .all()
        .map((row) => String(row.id)),
    }
  }
  prune(targetBytes = this.settings.targetBytes, dryRun = true) {
    if (!Number.isSafeInteger(targetBytes) || targetBytes < 0) throw Error('Invalid cleanup target')
    return this.tx(() => {
      this.sweep()
      const before = this.stats().bytes
      let removed = 0,
        bytes = 0
      const rows = this.sql(
        'SELECT id,bytes FROM objects WHERE id NOT IN (SELECT object FROM leases) AND id NOT IN (SELECT object FROM refs JOIN manifests ON manifest=id WHERE pinned=1) ORDER BY used,id'
      ).all() as Row[]
      for (const row of rows) {
        if (before - bytes <= targetBytes) break
        if (!dryRun) this.drop(row.id)
        bytes += row.bytes
        removed++
      }
      return { dryRun, removed, bytes, before, after: before - bytes }
    })
  }
  ensureSpace(bytes: number) {
    const { minFreeBytes, maxBytes, targetBytes } = this.settings
    const current = Number(this.sql('SELECT COALESCE(SUM(bytes),0) AS total FROM objects').get()!.total)
    const shortage = bytes + minFreeBytes - this.free()
    if (current + bytes <= maxBytes && shortage <= 0) return
    const target = Math.max(0, Math.min(targetBytes, current - shortage, maxBytes - bytes))
    if (this.prune(target, false).after + bytes > maxBytes || bytes + minFreeBytes > this.free())
      throw Error('Insufficient cache space. Free disk space, change the limits or use --no-cache.')
  }
  verify(repair = false) {
    const rows = this.sql('SELECT id,bytes FROM objects').all() as Row[]
    const damaged: string[] = []
    for (const { id } of rows) {
      if (!read(this.path(id), id)) {
        damaged.push(id)
        if (repair)
          this.tx(() => {
            if (!read(this.path(id), id)) this.drop(id)
          })
      }
    }
    return { checked: rows.length, damaged, repair }
  }
  /** Recover usable actions after an index loss. Always check bytes and respect quarantines. */
  recover(id: string) {
    const manifest = this.manifest(id)
    if (!manifest || manifest.identity.version !== 2 || this.quarantined(manifest.identity.full))
      throw Error('Invalid or quarantined manifest')
    let restored = 0
    this.tx(() => {
      for (const { object, action, start, end } of manifest.references) {
        const path = this.path(object)
        if (this.blocked(action) || !read(path, object, end - start)) continue
        this.sql('INSERT OR IGNORE INTO objects VALUES(?,?,?)').run(object, statSync(path).size, Date.now())
        restored += Number(
          this.sql('INSERT OR IGNORE INTO actions VALUES(?,?,?)').run(action, object, end - start).changes
        )
      }
    })
    this.publish(manifest, undefined, false)
    return { id, restored }
  }
}
