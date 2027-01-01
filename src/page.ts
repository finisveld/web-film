import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import type { Block, Film } from './plan.js'

// Never put page data into executable JavaScript or attributes without escaping it.
function json(value: unknown) {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

export function stage(film: Film, dir: string, blocks: Block[], blockFrames: number) {
  const file = (name: string) => pathToFileURL(resolve(dir, name))
  const entry = file(film.entry)
  entry.search = film.query ?? ''
  const viewport = film.viewport ?? { width: film.width, height: film.height }
  const context = {
    fps: film.fps,
    frameCount: film.frameCount,
    width: film.width,
    height: film.height,
    viewport,
    density: film.width / viewport.width,
    data: film.data,
  }
  const adapter = film.adapter ? `<script src="${file(film.adapter).href}"></script>` : ''
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{position:absolute;inset:0 auto auto 0;display:block;border:0;transform-origin:0 0}</style>
<body>${adapter}<script>
const options = ${json(context)}
const starts = ${json(blocks.map((b) => b.start))}
const view = document.createElement('iframe')
view.width = options.viewport.width
view.height = options.viewport.height
if (options.viewport.scale === 'transform') view.style.transform = 'scale('+options.density+')'
else view.style.zoom = options.density
let driver
let last = -2
window.ready = new Promise((resolve,reject) => {
  view.addEventListener('load', async () => {
    try {
      const page = view.contentWindow
      const doc = page.document
      await doc.fonts.ready
      if (page.innerWidth !== options.viewport.width || page.innerHeight !== options.viewport.height)
        throw Error('Unexpected layout viewport')
      const bounds = view.getBoundingClientRect()
      if (bounds.left !== 0 || bounds.top !== 0 || Math.abs(bounds.width - options.width) > 0.01 ||
          Math.abs(bounds.height - options.height) > 0.01) throw Error('Unexpected capture rectangle')
      for (const x of [1,options.width-2]) for (const y of [1,options.height-2]) {
        if (document.elementFromPoint(x,y) !== view) throw Error('Clipped capture rectangle')
      }
      driver = window.webFilmAdapter ? await window.webFilmAdapter(page, options) : page.film
      if (!driver && typeof page.seek === 'function') {
        await page.ready
        driver = {seekFrame: n => page.seek(n/options.fps)}
      }
      if (typeof driver?.seekFrame !== 'function') throw Error('Missing film.seekFrame(frame)')
      await driver.ready
      if ((driver.fps !== undefined && driver.fps !== options.fps) ||
          (driver.frameCount !== undefined && driver.frameCount !== options.frameCount))
        throw Error('Page clock disagrees with the film plan')
      resolve(true)
    } catch(e) {reject(e)}
  }, {once:true})
  view.src = ${json(entry.href)}
  document.body.append(view)
})
window.seek = async seconds => {
  await window.ready
  const i = Math.round(seconds * options.fps)
  const n = starts[Math.floor(i / ${blockFrames})] + i % ${blockFrames}
  if (!Number.isSafeInteger(n) || n < 0 || n >= options.frameCount) throw Error('Invalid mapped frame')
  await driver.seekFrame(n, {jump:n !== last + 1, first:last === -2})
  last = n
}
</script></body></html>`
}
