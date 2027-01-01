import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const [input, ...extra] = process.argv.slice(2)
if (!input?.endsWith('.tgz') || extra.length) {
  throw Error('Usage: node scripts/test-package.mjs <npm-pack-archive.tgz>')
}
const archive = resolve(input)
assert.ok(statSync(archive).isFile(), 'Expected a local npm pack archive')

// npm run supplies npm_execpath. On Windows invoke the CLI with Node, not npm.cmd.
const npmCli =
  process.env.npm_execpath ||
  (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : null)

// Run a real consumer module so bare imports and renderer workers resolve outside the checkout.
// Use the production APIs and actual CLI shims in the isolated installation.
const smoke = `import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { clip, compileProject, render } from '@finisveld/web-film'
import '@finisveld/web-film/runtime'
import '@finisveld/web-film/story'
import '@finisveld/web-film/canvas'
import '@finisveld/web-film/browser'

const sdk = createRequire(import.meta.resolve('@finisveld/web-film'))
for (const name of ['electron', 'seek2mp4']) {
  assert.throws(() => sdk.resolve(name), { code: 'MODULE_NOT_FOUND' }, name + ' must not be installed')
}

const dir = process.cwd()
const entry = 'solid.mjs'
const film = compileProject({
  name: 'Package smoke test', backend: 'canvas', entry, width: 64, height: 64, fps: 24,
  clips: [clip({ id: 'solid', entry, duration: 0.125 })],
}, dir)
const output = join(dir, 'solid.mp4')
const cache = join(dir, '.web-film')
const run = () => render(film, { output }, { dir, cache, encoder: 'x264' })
const first = await run()
assert.ok(first.encodedFrames > 0, 'Cold render did not encode frames')
const movie = statSync(output)
assert.ok(movie.isFile() && movie.size > 0, 'Expected a nonempty movie')
const second = await run()
assert.equal(second.encodedFrames, 0, 'Unchanged render re-encoded frames')
`

const scene = `export function createSurface({width,height}){ const pixels=Buffer.alloc(width*height*4);return {data:()=>pixels} }
export function draw({canvas,localFrame}) { canvas.data().fill(255-localFrame) }
`

const cwd = mkdtempSync(join(tmpdir(), 'web-film-package-'))
try {
  const options = { cwd, env: { ...process.env, NODE_PATH: '' }, stdio: 'inherit' }
  const npm = (args, stdio = 'inherit') =>
    execFileSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
      ...options,
      stdio,
      encoding: 'utf8',
    })

  const consumer = { private: true, type: 'module', scripts: { film: 'web-film' } }
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(consumer))
  npm(['install', '--no-audit', '--no-fund', '--omit=dev', archive])

  // Require a local shim before npm run can fall back to anything else on PATH.
  const bin = process.platform === 'win32' ? 'web-film.cmd' : 'web-film'
  assert.ok(statSync(join(cwd, 'node_modules', '.bin', bin)).isFile())
  const film = ['run', '--silent', 'film', '--']
  const schema = JSON.parse(npm([...film, 'schema', '--json'], ['ignore', 'pipe', 'inherit']))
  assert.ok(schema && typeof schema === 'object' && Object.keys(schema).length, 'Empty CLI schema')

  npm([...film, 'init', 'from-registry'])
  const starterPin = JSON.parse(readFileSync(join(cwd, 'from-registry/package.json'), 'utf8'))
    .devDependencies['@finisveld/web-film']
  assert.equal(
    starterPin,
    JSON.parse(readFileSync(join(cwd, 'node_modules/@finisveld/web-film/package.json'), 'utf8')).version
  )
  npm([...film, 'init', 'starter', '--package', archive])
  const starter = join(cwd, 'starter')
  const manifest = JSON.parse(readFileSync(join(starter, 'package.json'), 'utf8'))
  const dependency = manifest.devDependencies['@finisveld/web-film']
  assert.match(dependency, /^file:\.\/vendor\/web-film-[a-f0-9]{16}\.tgz$/)
  const copy = readFileSync(join(starter, dependency.slice('file:'.length)))
  assert.ok(copy.equals(readFileSync(archive)), 'init vendored a different archive')
  assert.ok(statSync(join(starter, 'web-film.config.mjs')).isFile())

  writeFileSync(join(cwd, 'solid.mjs'), scene)
  writeFileSync(join(cwd, 'smoke.mjs'), smoke)
  execFileSync(process.execPath, ['smoke.mjs'], options)
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
}
console.log('Package smoke test passed')
