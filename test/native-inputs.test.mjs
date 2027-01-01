import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileProject, clip, plan } from '../dist/index.js'
import { snapshot } from '../dist/cache.js'
import { narrowNativeInputs } from '../dist/native-inputs.js'

async function packageFile(root, name, manifest, entry) {
  const dir = join(root, 'node_modules', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(dir, entry), 'export default 1\n')
}

test('narrows npm v3 inputs to reachable native packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'web-film-native-'))
  try {
    const platformPackage = 'canvas-native-' + process.platform
    const otherPlatform = process.platform === 'darwin' ? 'linux' : 'darwin'
    await packageFile(
      root,
      'canvas',
      {
        name: 'canvas',
        version: '1.0.0',
        main: 'index.js',
        dependencies: { 'canvas-addon': '1.0.0' },
        optionalDependencies: { [platformPackage]: '1.0.0' },
      },
      'index.js'
    )
    await packageFile(
      root,
      'canvas-addon',
      { name: 'canvas-addon', version: '1.0.0', main: 'index.js' },
      'index.js'
    )
    await packageFile(
      root,
      platformPackage,
      { name: platformPackage, version: '1.0.0', os: [process.platform], main: 'index.js' },
      'index.js'
    )
    await packageFile(
      root,
      'canvas-native-' + otherPlatform,
      { name: 'canvas-native-' + otherPlatform, version: '1.0.0', os: [otherPlatform], main: 'index.js' },
      'index.js'
    )
    await writeFile(
      join(root, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/canvas': {
            version: '1.0.0',
            resolved: 'https://registry.test/canvas.tgz',
            integrity: 'sha512-canvas',
            dependencies: { 'canvas-addon': '1.0.0' },
            optionalDependencies: { [platformPackage]: '1.0.0' },
          },
          'node_modules/canvas-addon': {
            version: '1.0.0',
            resolved: 'https://registry.test/canvas-addon.tgz',
            integrity: 'sha512-addon',
          },
          ['node_modules/' + platformPackage]: {
            version: '1.0.0',
            resolved: 'https://registry.test/platform.tgz',
            integrity: 'sha512-platform',
            optional: true,
            os: [process.platform],
          },
          ['node_modules/canvas-native-' + otherPlatform]: {
            version: '1.0.0',
            resolved: 'https://registry.test/other.tgz',
            integrity: 'sha512-other',
            optional: true,
            os: [otherPlatform],
          },
          'node_modules/unrelated-dev': {
            version: '1.0.0',
            resolved: 'https://registry.test/dev.tgz',
            integrity: 'sha512-dev',
            dev: true,
          },
        },
      })
    )

    const first = narrowNativeInputs(root, ['canvas'])
    assert.ok(first)
    assert.deepEqual(
      first.files,
      [
        'node_modules/canvas-addon/index.js',
        'node_modules/canvas-addon/package.json',
        'node_modules/canvas/index.js',
        'node_modules/canvas/package.json',
        'node_modules/' + platformPackage + '/index.js',
        'node_modules/' + platformPackage + '/package.json',
      ].sort()
    )
    const selected = Object.keys(JSON.parse(first.lock).packages).sort()
    assert.deepEqual(
      selected,
      ['node_modules/' + platformPackage, 'node_modules/canvas', 'node_modules/canvas-addon'].sort()
    )

    await writeFile(
      join(root, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/canvas': {
            version: '1.0.0',
            resolved: 'https://registry.test/canvas.tgz',
            integrity: 'sha512-canvas',
            dependencies: { 'canvas-addon': '1.0.0' },
            optionalDependencies: { [platformPackage]: '1.0.0' },
          },
          'node_modules/canvas-addon': {
            version: '1.0.0',
            resolved: 'https://registry.test/canvas-addon.tgz',
            integrity: 'sha512-addon',
          },
          ['node_modules/' + platformPackage]: {
            version: '1.0.0',
            resolved: 'https://registry.test/platform.tgz',
            integrity: 'sha512-platform',
            optional: true,
            os: [process.platform],
          },
          ['node_modules/canvas-native-' + otherPlatform]: {
            version: '1.0.0',
            resolved: 'https://registry.test/other.tgz',
            integrity: 'sha512-other',
            optional: true,
            os: [otherPlatform],
          },
          'node_modules/unrelated-dev': {
            version: '9.9.9',
            resolved: 'https://registry.test/dev-2.tgz',
            integrity: 'sha512-dev-2',
            dev: true,
          },
        },
      })
    )
    const second = narrowNativeInputs(root, ['canvas'])
    assert.ok(second)
    assert.equal(second.lock, first.lock)
    assert.deepEqual(second.files, first.files)
    await writeFile(join(root, 'surface.mjs'), "import 'canvas'; export const createSurface=()=>({})")
    await writeFile(join(root, 'draw.mjs'), 'export function draw(){}')
    const build = () =>
      compileProject(
        {
          backend: 'canvas',
          entry: 'surface.mjs',
          width: 80,
          height: 80,
          clips: [clip({ id: 'a', entry: 'draw.mjs', duration: 1 })],
        },
        root
      )
    const original = build()
    assert.ok(!original.inputs.includes('package-lock.json'))
    const locked = snapshot(original, root, {})
    const key = () => snapshot(build(), root, {}).key(plan(original).blocks[0])
    const initial = key()
    const path = join(root, 'package-lock.json')
    const lock = JSON.parse(await readFile(path, 'utf8'))
    lock.packages['node_modules/dev-only'] = { version: '1', dev: true }
    await writeFile(path, JSON.stringify(lock))
    assert.equal(locked.current(), false)
    assert.throws(() => snapshot(original, root, {}), /Compiled inputs changed/)
    assert.equal(key(), initial)
    await writeFile(join(root, 'node_modules', platformPackage, 'index.js'), 'export default 2')
    assert.notEqual(key(), initial)
    await writeFile(join(root, 'yarn.lock'), 'unrelated')
    assert.ok(build().inputs.includes('package-lock.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
