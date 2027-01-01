import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { audioCache, audioKey } from '../dist/audio-cache.js'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'audio-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const key = audioKey(['track', 48000])
const audio = Buffer.from([0, 255, 128, 1])

test('keys are SHA-256 of JSON; invalid keys never reach the producer', (t) => {
  assert.equal(key, createHash('sha256').update('["track",48000]').digest('hex'))
  const dir = workspace(t)
  for (const bad of [key.toUpperCase(), key.slice(1), key + '0', 'g'.repeat(64), '../' + key]) {
    assert.throws(() => audioCache(dir, bad, assert.fail), TypeError)
  }
  assert.deepEqual(readdirSync(dir), [])
})

test('undefined directory always produces', () => {
  for (const data of [audio, Buffer.alloc(0)]) {
    assert.deepEqual(
      audioCache(undefined, key, () => data),
      { data, hit: false }
    )
  }
})

test('independent entries preserve binary and empty buffers', (t) => {
  const dir = join(workspace(t), 'cache')
  const entries = [
    [key, audio],
    [audioKey('silence'), Buffer.alloc(0)],
  ]
  for (const [id, data] of entries) {
    assert.deepEqual(
      audioCache(dir, id, () => data),
      { data, hit: false }
    )
  }
  for (const [id, data] of entries) {
    assert.deepEqual(audioCache(dir, id, assert.fail), { data, hit: true })
  }
  assert.equal(readdirSync(dir).length, 2)
})

test('each read verifies the bytes and replaces damaged entries by rename', (t) => {
  const dir = workspace(t)
  audioCache(dir, key, () => audio)
  const file = join(dir, readdirSync(dir)[0])
  const corrupt = readFileSync(file)
  corrupt[corrupt.length - 1] ^= 1
  for (const damage of [corrupt, corrupt.subarray(0, 1)]) {
    writeFileSync(file, damage)
    const old = join(dir, `old-${damage.length}`)
    linkSync(file, old)
    assert.deepEqual(
      audioCache(dir, key, () => audio),
      { data: audio, hit: false }
    )
    assert.deepEqual(readFileSync(old), damage)
    assert.deepEqual(audioCache(dir, key, assert.fail), { data: audio, hit: true })
  }
})

test('producer failure leaves valid entries and unrelated files and directories intact', (t) => {
  const dir = workspace(t)
  audioCache(dir, key, () => audio)
  mkdirSync(join(dir, 'other'))
  const sibling = join(dir, 'keep.tmp')
  writeFileSync(sibling, 'keep')
  const before = readdirSync(dir)
  const failure = new Error('encoding failed')
  assert.throws(
    () =>
      audioCache(dir, audioKey('new'), () => {
        throw failure
      }),
    (e) => e === failure
  )
  assert.deepEqual(readdirSync(dir), before)
  assert.equal(readFileSync(sibling, 'utf8'), 'keep')
  assert.deepEqual(audioCache(dir, key, assert.fail), { data: audio, hit: true })
})

test('a failed publish removes only its own temporary file and allows a retry', (t) => {
  const dir = workspace(t)
  const path = join(dir, key + '.cache')
  const sibling = path + '.other.tmp'
  writeFileSync(sibling, 'in progress')
  // A directory appears after the miss. The rename error code varies by OS.
  assert.throws(
    () =>
      audioCache(dir, key, () => {
        mkdirSync(path)
        return audio
      }),
    { syscall: 'rename' }
  )
  assert.equal(readFileSync(sibling, 'utf8'), 'in progress')
  assert.equal(readdirSync(dir).length, 2)
  rmdirSync(path)
  assert.deepEqual(
    audioCache(dir, key, () => audio),
    { data: audio, hit: false }
  )
  assert.deepEqual(audioCache(dir, key, assert.fail), { data: audio, hit: true })
})
