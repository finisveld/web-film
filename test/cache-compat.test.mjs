import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

test('machine fingerprints include shared code and only the selected backend', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-compat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (name, text) => writeFileSync(join(dir, name), text)

  // Keep encoder and GPU reports constant without launching external programs.
  t.mock.method(childProcess, 'execFileSync', (command) => command)
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  write('package.json', '{"type":"module"}')
  write('story.js', 'export const partitionReader = null')
  write('entry.js', '// film')
  for (const pkg of ['seek2mp4', 'electron']) mkdirSync(join(dir, 'node_modules', pkg), { recursive: true })
  write('node_modules/seek2mp4/package.json', '{"main":"index.js"}')
  write('node_modules/seek2mp4/index.js', '// browser driver')
  write('node_modules/electron/package.json', '{"version":"1.0.0"}')

  const source = readFileSync(new URL('../dist/cache.js', import.meta.url), 'utf8')
  const code = {
    runtime: '// runtime',
    layers: '// static layers',
    media: '// media',
    plan: '// plan',
    cache: source,
    'paint-worker': '// worker',
    'paint-pool': '// pool',
    pipeline: '// pipeline',
    browser: '// browser',
    page: '// page',
    canvas: '// canvas',
  }
  for (const [name, text] of Object.entries(code)) write(`${name}.js`, text)

  const url = pathToFileURL(join(dir, 'cache.js'))
  let run = 0
  async function fingerprints() {
    // Reload module-level digests and the per-backend machine cache after each edit.
    const { snapshot } = await import(`${url}?run=${run++}`)
    const film = { entry: 'entry.js', width: 16, height: 16, fps: 1, frameCount: 1 }
    const full = (backend, inputs = []) => snapshot({ ...film, backend, inputs }, dir, {}).full
    return {
      canvas: full('canvas'),
      browser: full('browser'),
      declared: full('canvas', ['browser.js', 'page.js']),
    }
  }

  const before = await fingerprints()
  for (const [name, text] of Object.entries(code)) {
    write(`${name}.js`, text + '\n// edited')
    const after = await fingerprints()
    write(`${name}.js`, text)
    assert.equal(after.canvas !== before.canvas, name !== 'browser' && name !== 'page', `Canvas: ${name}`)
    assert.equal(
      after.browser !== before.browser,
      !['canvas', 'paint-worker', 'paint-pool', 'pipeline'].includes(name),
      `Browser: ${name}`
    )
    assert.notEqual(after.declared, before.declared, `Canvas with declared inputs: ${name}`)
  }
})
