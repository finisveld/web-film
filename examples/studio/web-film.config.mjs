import { createHash } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clip, compileProject } from '../../dist/index.js'
import { componentTimeline } from '../../dist/studio-runtime.js'
import { scenes } from './scenes.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const screen = { name: 'Paper cube', width: 1280, height: 720, fps: 30 }
const load = (file) => JSON.parse(readFileSync(file, 'utf8'))

export function studio({ dir = root } = {}) {
  const file = join(dir, 'overrides.json')
  const getRevision = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  return {
    ...screen,
    entry: 'live.mjs',
    sources: ['cube.mjs'],
    getRevision,
    async save(edits, expected) {
      // Validate the draft against the saved document and the author-owned limits.
      if (expected !== getRevision()) throw Error('Overrides changed. Reload before saving.')
      const saved = load(file)
      const initial = componentTimeline(scenes, saved)
      const next = componentTimeline(initial.scenes, edits)
      for (const { id, hold, travel, parameters } of next.scenes) {
        if (!Object.hasOwn(edits, id)) continue
        saved[id] = {
          hold,
          travel,
          parameters: Object.fromEntries(
            Object.entries(parameters).map(([name, { value, keys }]) => [name, { value, keys }])
          ),
        }
      }
      const temp = file + '.tmp'
      writeFileSync(temp, JSON.stringify(saved, null, 2) + '\n', { flag: 'wx' })
      try {
        if (expected !== getRevision()) throw Error('Overrides changed. Reload before saving.')
        renameSync(temp, file)
      } catch (error) {
        rmSync(temp, { force: true })
        throw error
      }
      return getRevision()
    },
  }
}

export default function picture() {
  const timeline = componentTimeline(scenes, load(join(root, 'overrides.json')))
  const clips = timeline.scenes.map((data) =>
    clip({
      id: data.id,
      entry: 'capture.mjs',
      data,
      duration: (data.hold + data.travel) / 1000,
    })
  )
  return compileProject({ ...screen, clips, guards: ['overrides.json', 'scenes.mjs'] }, root)
}
