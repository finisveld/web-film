import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function sha256(value: string | Buffer): Buffer {
  return createHash('sha256').update(value).digest()
}

export function audioKey(parts: unknown): string {
  return sha256(JSON.stringify(parts)).toString('hex')
}

// Publish the raw SHA-256 digest and audio together in one rename.
function store(path: string, data: Buffer): void {
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx')
  try {
    try {
      writeFileSync(fd, sha256(data))
      writeFileSync(fd, data)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, path)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}

export function audioCache(
  directory: string | undefined,
  key: string,
  produce: () => Buffer
): { data: Buffer; hit: boolean } {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
    throw new TypeError('Expected a 64-character lowercase hex SHA-256 key')
  }
  if (directory === undefined) return { data: produce(), hit: false }

  const path = join(directory, `${key}.cache`)
  try {
    const entry = readFileSync(path)
    const data = entry.subarray(32)
    if (sha256(data).equals(entry.subarray(0, 32))) return { data, hit: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const data = produce()
  mkdirSync(directory, { recursive: true })
  store(path, data)
  return { data, hit: false }
}
