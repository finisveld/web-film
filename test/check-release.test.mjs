import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkRelease } from '../scripts/check-release.mjs'

const script = fileURLToPath(new URL('../scripts/check-release.mjs', import.meta.url))
const publishConfig = {
  access: 'public',
  registry: 'https://registry.npmjs.org/',
}

function fixture(t, { manifest, changeLock } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const pkg = {
    name: '@finisveld/web-film',
    version: '1.2.3',
    license: 'MIT',
    engines: { node: '>=22.14.0' },
    publishConfig,
    dependencies: { esbuild: '0.28.2' },
    devDependencies: { seek2mp4: '0.2.12', helper: 'file:./tools' },
    peerDependencies: { seek2mp4: '0.2.12' },
    peerDependenciesMeta: { seek2mp4: { optional: true } },
    ...manifest,
  }
  const root = structuredClone(pkg)
  delete root.publishConfig
  const lock = {
    name: pkg.name,
    version: pkg.version,
    lockfileVersion: 3,
    packages: { '': root },
  }
  changeLock?.(lock, root)

  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock))
  writeFileSync(join(dir, 'LICENSE'), 'MIT License\n')
  return dir
}

test('CLI checks the working directory and reports missing files', (t) => {
  const dir = fixture(t)
  const pass = spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: 'utf8',
  })
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /passed/)

  rmSync(join(dir, 'package-lock.json'))
  rmSync(join(dir, 'LICENSE'))
  const fail = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
  assert.equal(fail.status, 1)
  assert.match(fail.stderr, /package-lock\.json/)
  assert.match(fail.stderr, /LICENSE/)
})

test('accepts reordered maps, local dev tools and remote specs', (t) => {
  const dir = fixture(t, {
    manifest: {
      publishConfig: { access: 'public', registry: 'https://registry.npmjs.org' },
      dependencies: {
        lib: '~1.2.0',
        binary: 'https://example.org/tool.tgz',
        alias: 'npm:@example/tool@1',
        other: 'owner/repo#main',
      },
      optionalDependencies: {},
    },
    changeLock(lock, root) {
      root.devDependencies = { helper: 'file:./tools', seek2mp4: '0.2.12' }
      delete root.optionalDependencies
    },
  })
  assert.deepEqual(checkRelease(dir), [])
})

test('rejects a stale lock header and missing root', (t) => {
  const dir = fixture(t, {
    changeLock(lock) {
      lock.lockfileVersion = 2
      lock.name = 'another-package'
      lock.version = '1.2.2'
      delete lock.packages['']
    },
  })
  const errors = checkRelease(dir).join('\n')
  for (const field of ['lockfileVersion', 'name', 'version', 'packages[""]']) {
    assert.ok(errors.includes(field), errors)
  }
})

for (const [field, value] of Object.entries({
  name: 'another-package',
  version: '1.2.2',
  engines: { node: '>=20' },
  dependencies: { esbuild: '0.28.1' },
  optionalDependencies: { extra: '1' },
  devDependencies: { seek2mp4: '0.2.12' },
  peerDependencies: {},
  peerDependenciesMeta: { seek2mp4: { optional: false } },
})) {
  test(`rejects lock root drift in ${field}`, (t) => {
    const dir = fixture(t, {
      changeLock(lock, root) {
        root[field] = value
      },
    })
    const errors = checkRelease(dir).join('\n')
    assert.ok(errors.includes(`packages[""].${field}`), errors)
  })
}

test('requires explicit public npm settings', (t) => {
  const dir = fixture(t, { manifest: { publishConfig: undefined } })
  const errors = checkRelease(dir).join('\n')
  assert.match(errors, /publishConfig\.access/)
  assert.match(errors, /publishConfig\.registry/)
})

for (const [field, manifest] of [
  ['name', { name: 'another-package' }],
  ['version', { version: undefined }],
  ['private', { private: true }],
  ['license', { license: 'ISC' }],
  ['engines.node', { engines: undefined }],
  ['dependencies', { dependencies: [] }],
  ['publishConfig.access', { publishConfig: { ...publishConfig, access: 'restricted' } }],
  [
    'publishConfig.registry',
    {
      publishConfig: {
        ...publishConfig,
        registry: 'https://registry.npmjs.org.example.org/',
      },
    },
  ],
  ['peerDependencies.seek2mp4', { peerDependencies: undefined }],
  ['devDependencies.seek2mp4', { devDependencies: { seek2mp4: '0.2.11' } }],
  ['seek2mp4.optional', { peerDependenciesMeta: { seek2mp4: { optional: false } } }],
  ['seek2mp4', { dependencies: { seek2mp4: '0.2.12' } }],
]) {
  test(`checks ${field} even with a matching lock`, (t) => {
    const errors = checkRelease(fixture(t, { manifest })).join('\n')
    assert.ok(errors.includes(field), errors)
  })
}

test('rejects local and empty production specs', (t) => {
  for (const spec of [
    'file:../lib',
    'link:lib',
    'workspace:*',
    ' ./lib',
    '../lib',
    '/tmp/lib',
    '~/lib',
    'C:\\lib',
    '..\\lib',
    'lib.tgz',
    'vendor/libs/tool',
    '',
    null,
  ]) {
    const dir = fixture(t, {
      manifest: {
        dependencies: { lib: spec },
        optionalDependencies: { tool: spec },
      },
    })
    const errors = checkRelease(dir).join('\n')
    assert.match(errors, /dependencies\.lib/, String(spec))
    assert.match(errors, /optionalDependencies\.tool/, String(spec))
  }
})

test('reports malformed inputs without crashing', (t) => {
  const dir = fixture(t)
  writeFileSync(join(dir, 'package.json'), '{')
  writeFileSync(join(dir, 'package-lock.json'), 'null')
  writeFileSync(join(dir, 'LICENSE'), 'Apache License')
  const errors = checkRelease(dir).join('\n')
  assert.match(errors, /package\.json.*JSON/)
  assert.match(errors, /package-lock\.json.*object/)
  assert.match(errors, /LICENSE.*MIT/)
})
