import { writeFileSync, existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Renderer } from 'seek2mp4'
import { digest } from './cache.js'
import { stage } from './page.js'
import type { Film, Block } from './plan.js'
import type { Settings } from './profile.js'

export { stage }
export function browserCapture(film: Film, dir: string, root: string, settings: Settings) {
  let renderer: Renderer | undefined
  let previous: string | undefined
  return {
    async capture(blocks: Block[], file: string, revision: string, signal?: AbortSignal, warm = true) {
      const stride = blocks[0]!.end - blocks[0]!.start
      const map = join(root, revision + '.js')
      const html = warm
        ? stage(film, dir, [], 1, undefined, pathToFileURL(map).href)
        : stage(film, dir, blocks, stride)
      // The public renderer serializes jobs. Swap only the mapping, leaving the measured page mounted.
      const frames = blocks.reduce((sum, b) => sum + b.end - b.start, 0)
      if (warm)
        writeFileSync(
          map,
          'window.webFilmMap=' + JSON.stringify({ stride, frames, starts: blocks.map((b) => b.start) })
        )
      const entry = join(root, (warm ? digest(revision, html) : randomUUID()) + '.html')
      if (!existsSync(entry)) writeFileSync(entry, html)
      signal?.throwIfAborted()
      const start = performance.now()
      renderer ??= await (await import('seek2mp4')).createRenderer({ ...settings, entry })
      const ready = performance.now()
      const result = await renderer
        .render({
          entry,
          output: file,
          duration: frames / film.fps,
          segmentSeconds: stride / film.fps,
          audio: 'none',
          signal,
        })
        .catch(async (error) => {
          // An interrupted worker may be between two samples of its previous map.
          const failed = renderer
          previous = undefined
          renderer = undefined
          await failed?.close()
          throw error
        })
      if (result.frames !== frames) throw Error('Incomplete capture')
      if (result.encoder !== settings.encoder)
        throw Error('Encoder changed during capture. Choose an available encoder.')
      const reusedPage = previous === entry
      previous = entry
      return {
        frames,
        reusedPage,
        encoder: String(result.encoder),
        workers: result.workers,
        setupMs: Math.round(ready - start),
        ms: Math.round(result.wallMs),
      }
    },
    async close() {
      await renderer?.close()
    },
  }
}
