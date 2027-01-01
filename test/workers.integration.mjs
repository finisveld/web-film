import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { clip, compare, compileProject, render } from '../dist/index.js'

const encoder = process.env.WEB_FILM_TEST_ENCODER || 'x264'
const fps = 12
const frames = 3 * fps

async function exercise(root) {
  const dir = await mkdtemp(join(root, 'project-'))
  await writeFile(
    join(dir, 'surface.mjs'),
    `export function createSurface({ width, height }) {
      // An isolated view of a larger allocation must never transfer its guard bytes.
      const pixels = Buffer.alloc(width * height * 4 + 64, 127).subarray(32, -32)
      return { data: () => pixels }
    }`
  )
  await writeFile(
    join(dir, 'scene.mjs'),
    `import { isMainThread } from 'node:worker_threads'

    export async function draw({ canvas, localFrame, data }) {
      if (!isMainThread && localFrame % 7 === 0) {
        await new Promise(resolve => setTimeout(resolve, 8))
      }
      if (data.fail && !isMainThread) throw Error('intentional worker draw failure')
      const red = localFrame * 7
      canvas.data().fill(Buffer.from([red, 255 - red, (localFrame % 2) * 255, 255]))
    }`
  )

  async function capture(output, workers, fail = false) {
    // Exercise the project override as well as the explicit one used by a serial reference.
    const film = compileProject(
      {
        backend: 'canvas',
        encoding: { workers: 2 },
        inputs: ['surface.mjs'],
        entry: 'surface.mjs',
        width: 160,
        height: 96,
        fps,
        clips: [clip({ id: 'motion', entry: 'scene.mjs', duration: frames / fps, data: { fail } })],
      },
      dir
    )
    const cache = await mkdtemp(join(root, 'cache-'))
    return render(film, { output }, { dir, cache, encoder, workers })
  }

  const a = join(root, 'parallel.mp4')
  const b = join(root, 'serial.mp4')
  const parallel = await capture(a)
  assert.equal(parallel.runs[0].workers, 2)
  const serial = await capture(b, 1)
  assert.equal(serial.runs[0].workers, 1)
  assert.equal(compare(a, b, frames, 0).exact, true, 'parallel and serial frames differ')

  const previous = await readFile(a)
  assert.ok(previous.length > 0)
  await assert.rejects(
    () => capture(a, 2, true),
    (error) => /intentional worker draw failure/.test(`${error} ${error.cause}`)
  )
  assert.deepEqual(await readFile(a), previous)
}

if (process.argv[2] === '--exercise') {
  await exercise(process.argv[3])
} else {
  test('native workers preserve frame order and leave the previous output intact on draw failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'web-film-workers-'))
    try {
      // Bound process exit too: a leaked worker can keep Node alive even after render rejects.
      await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--exercise', root], {
        timeout: 60_000,
        killSignal: 'SIGKILL',
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
