import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { init } from '../dist/scaffold.js'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-film-init-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, directory: join(root, 'project') }
}

function checkProject(directory, dependency) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  assert.equal(manifest.devDependencies['@finisveld/web-film'], dependency)
  assert.equal(manifest.devDependencies.seek2mp4, '0.2.12')
  assert.ok(existsSync(join(directory, 'scenes', 'title.mjs')))
  assert.ok(existsSync(join(directory, 'web-film.config.mjs')))
  assert.ok(!existsSync(join(directory, 'node_modules')))
}

test('init pins the running package version, not the working directory version', (t) => {
  const { root, directory } = workspace(t)
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.0.0-unrelated' }))
  const cwd = process.cwd()
  try {
    process.chdir(root)
    const result = init(directory)
    assert.equal(result.package, version)
    assert.equal(result.sha256, undefined)
  } finally {
    process.chdir(cwd)
  }
  checkProject(directory, version)
  assert.ok(!existsSync(join(directory, 'vendor')))
})

test('init copies the reviewed archive and preserves its dependency and return fields', (t) => {
  const { root, directory } = workspace(t)
  const archive = join(root, 'reviewed.tgz')
  const bytes = Buffer.from('local archive fixture')
  writeFileSync(archive, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const file = 'web-film-' + sha256.slice(0, 16) + '.tgz'

  assert.deepEqual(init(directory, archive), {
    directory,
    sha256,
    package: file,
    next: ['npm install', 'npm run --silent film -- status --json'],
  })
  checkProject(directory, 'file:./vendor/' + file)
  assert.deepEqual(readFileSync(join(directory, 'vendor', file)), bytes)
})

test('init rejects invalid explicit archives instead of falling back to the registry', (t) => {
  const { root, directory } = workspace(t)
  const folder = join(root, 'folder.tgz')
  mkdirSync(folder)
  for (const archive of ['', join(root, 'wrong.zip'), folder]) {
    assert.throws(() => init(directory, archive), /Expected a local package archive/)
    assert.ok(!existsSync(directory))
  }
})
