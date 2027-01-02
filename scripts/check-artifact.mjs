import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const modules = [
  'index',
  'audio',
  'audio-ab',
  'audio-cache',
  'audio-cli',
  'audio-dialogue',
  'audio-diff',
  'audio-pcm',
  'audio-plan',
  'audio-proof',
  'audio-source',
  'cli',
  'media',
  'cache',
  'page',
  'plan',
  'runtime',
  'story',
  'browser',
  'canvas',
  'compiler',
  'finish',
  'profile',
  'proof',
  'render',
  'report',
  'store',
  'cache-cli',
  'contract',
  'studio',
  'studio-runtime',
  'studio-component',
  'studio-live',
  'studio-media',
  'studio-theme',
  'native-inputs',
  'scaffold',
  'layers',
  'pipeline',
  'paint-pool',
  'paint-worker',
]

export function allowedPackageFiles() {
  return [
    'package.json',
    'dist/studio.css',
    'dist/studio-client.js',
    'README.md',
    'LICENSE',
    'skills/web-film/SKILL.md',
    'skills/web-film/agents/openai.yaml',
    'examples/clock/index.html',
    'examples/clock/web-film.config.mjs',
    ...modules.flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`]),
  ]
}

function entry(name) {
  return { types: `./dist/${name}.d.ts`, import: `./dist/${name}.js` }
}

function checkManifest(packed, local) {
  const pkg = JSON.parse(packed.toString())
  const { version } = JSON.parse(local.toString())
  assert.equal(pkg.name, '@finisveld/web-film', 'Unexpected package name')
  assert.ok(typeof version === 'string' && version.length > 0, 'Missing local version')
  assert.equal(pkg.version, version, 'Packed version differs from local version')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT', 'Unexpected package license')
  assert.deepEqual(pkg.bin, { 'web-film': './dist/cli.js' }, 'Unexpected package bins')
  assert.deepEqual(
    pkg.exports,
    {
      '.': entry('index'),
      './runtime': entry('runtime'),
      './studio': entry('studio-runtime'),
      './story': entry('story'),
      './canvas': entry('canvas'),
      './browser': entry('browser'),
    },
    'Unexpected package exports'
  )
}

function checkArtifact(path) {
  assert.ok(statSync(path).isFile(), 'Expected a .tgz file')
  // Use the same archive bytes for every read, without unpacking anything to disk.
  const archive = readFileSync(path)
  assert.ok(archive[0] === 0x1f && archive[1] === 0x8b, 'Expected a gzip archive')
  const tar = (args, maxBuffer = 1024 * 1024) =>
    execFileSync('tar', args, {
      input: archive,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, TAR_OPTIONS: '' },
    })
  const list = (flags) =>
    tar([flags, '-'])
      .toString()
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)

  const files = allowedPackageFiles()
  assert.deepEqual(
    list('-tzf').sort(),
    files.map((file) => `package/${file}`).sort(),
    'Packed files do not match the allowlist'
  )
  assert.ok(
    list('-tvzf').every((line) => line.startsWith('-')),
    'Expected only regular files in the package'
  )

  for (const file of files) {
    const local = readFileSync(new URL(`../${file}`, import.meta.url))
    const packed = tar(['-xOzf', '-', `package/${file}`], Math.max(local.length, 1024 * 1024))
    if (file === 'package.json') checkManifest(packed, local)
    if (file === 'LICENSE') assert.match(packed.toString(), /^MIT License\r?\n/)
    if (file === 'dist/cli.js') assert.match(packed.toString(), /^#!\/usr\/bin\/env node\r?\n/)
    assert.ok(packed.equals(local), `Packed ${file} differs from the local build`)
  }
  console.log(`Verified ${path} (${files.length} files)`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2)
    if (args.length !== 1 || !args[0].endsWith('.tgz')) {
      throw new Error('Usage: node scripts/check-artifact.mjs <package.tgz>')
    }
    checkArtifact(args[0])
  } catch (error) {
    console.error(`check-artifact: ${error.message}`)
    process.exitCode = 1
  }
}
