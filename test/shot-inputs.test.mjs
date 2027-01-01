import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { snapshot } from '../dist/cache.js'
import { clip, compileProject, plan } from '../dist/index.js'

// Keep the renderer identical so only the declared scene inputs can change a key.
const shots = {
  a: ['a.mjs'],
  transition: ['a.mjs', 'b.mjs'],
  b: ['b.mjs'],
  c: ['c.mjs'],
}

function actionKeys(dir) {
  const film = compileProject(
    {
      backend: 'canvas',
      entry: 'surface.mjs',
      inputs: ['surface.mjs'],
      width: 64,
      height: 64,
      clips: Object.entries(shots).map(([id, inputs]) =>
        clip({ id, entry: 'renderer.mjs', duration: 1, inputs })
      ),
    },
    dir
  )
  const cache = snapshot(film, dir, { quality: 'master' })
  const { blocks } = plan(film)
  assert.deepEqual(
    blocks.map((block) => block.shots),
    Object.keys(shots).map((id) => [id])
  )
  return Object.fromEntries(blocks.map((block) => [block.shots[0], cache.key(block)]))
}

for (const [scene, expected] of [
  ['a', ['a', 'transition']],
  ['b', ['transition', 'b']],
]) {
  test(`native compileProject: editing ${scene} changes only its key and the transition key`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'web-film-shot-inputs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const write = (file, source) => writeFileSync(join(dir, file), source)
    write('surface.mjs', 'export function createSurface() {}')
    write('renderer.mjs', 'export function render() {}')
    for (const id of ['a', 'b', 'c']) write(`${id}.mjs`, `export const color = '${id}'`)

    const before = actionKeys(dir)
    write(`${scene}.mjs`, "export const color = 'updated'")
    const after = actionKeys(dir)
    assert.deepEqual(
      Object.keys(shots).filter((id) => before[id] !== after[id]),
      expected
    )
  })
}
