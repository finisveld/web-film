import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve, relative, extname, dirname, sep } from 'node:path'
import { once } from 'node:events'
import { analyze } from './report.js'
import { stage } from './page.js'
import { integer, type Film } from './plan.js'
import type { Options } from './profile.js'
import { studioHtml } from './studio-theme.js'

export interface StudioOptions extends Options {
  variant?: string
  port?: number
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
}

export async function serveStudio(input: Film, options: StudioOptions = {}) {
  const dir = resolve(options.dir ?? '.')
  const base = '/' + randomUUID() + '/'
  const server = createServer()
  const port = integer(options.port ?? 0, 'port', 0, 65535)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Cannot open Studio')
  const host = '127.0.0.1:' + address.port,
    origin = 'http://' + host
  const editions = input.editions ?? []
  const initial = options.variant ?? editions[0]
  const client = readFileSync(new URL('./studio-client.js', import.meta.url))
  async function open(film: Film, quality: 'preview' | 'master', variant?: string) {
    const info = analyze(film, {}, { ...options, quality })
    const token = randomUUID()
    const files = new Map<string, string>()
    const url = (name: string) => {
      const path = resolve(dir, name)
      const inside = relative(dirname(resolve(dir, film.entry)), path)
        .split(sep)
        .join('/')
      const target =
        inside.startsWith('..') || inside.includes(':') ? 'external/' + randomUUID() + extname(path) : inside
      const link = new URL(
        base + token + '/assets/' + target.split('/').map(encodeURIComponent).join('/'),
        origin
      )
      files.set(link.pathname, path)
      return link
    }
    const native = film.backend === 'canvas'
    const nativeSurface = native ? await (await import('./canvas.js')).surface(film, dir) : undefined
    if (!native) {
      for (const path of [...(film.inputs ?? []), ...(film.shots ?? []).flatMap((s) => s.inputs ?? [])])
        if (mime[extname(path)]) url(path)
    }
    const stageHtml = native
      ? ''
      : stage(film, dir, [{ start: 0, end: film.frameCount, source: 0, shots: [] }], film.frameCount, url)
    const data = {
      name: film.name ?? 'Film',
      token,
      quality,
      variant,
      editions,
      native,
      fps: film.fps,
      frameCount: film.frameCount,
      width: film.width,
      height: film.height,
      shots: info.shots,
      previewOnly: film.previewOnly,
      cached: info.cachedFrames,
      still: info.repeatedFrames,
    }
    return { data, nativeSurface, files, stageHtml }
  }
  type View = Awaited<ReturnType<typeof open>>
  let current: View
  try {
    current = await open(input, options.quality ?? 'preview', initial)
  } catch (e) {
    server.close()
    throw e
  }
  async function dispose(view: View) {
    const n = view.nativeSurface
    try {
      await n?.player.close()
    } finally {
      await n?.canvas.dispose?.()
    }
  }
  let serial: Promise<unknown> = Promise.resolve()
  function ordered(fn: () => Promise<void>) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }
  function send(res: ServerResponse, type: string, body: Uint8Array | string, code = 200) {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    res.end(body)
  }
  server.on('request', (req, res) => {
    const plain = 'text/plain; charset=utf-8'
    const reject = () => send(res, plain, 'Not found', 404)
    if (
      req.method !== 'GET' ||
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== origin) ||
      !req.url?.startsWith(base) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    )
      return reject()
    const url = new URL(req.url, origin)
    const route = url.pathname.slice(base.length)
    const json = (value: unknown) => send(res, 'application/json', JSON.stringify(value))
    async function serve() {
      if (url.origin !== origin || !url.pathname.startsWith(base)) return reject()
      if (route === '') return send(res, mime['.html']!, studioHtml)
      if (route === 'ui.js') return send(res, mime['.js']!, client)
      if (route === 'project') return json(current.data)
      const prefix = current.data.token + '/'
      if (!route.startsWith(prefix)) return reject()
      const resource = route.slice(prefix.length)
      if (resource === 'stage') return send(res, mime['.html']!, current.stageHtml)
      if (resource.startsWith('frame/') && current.nativeSurface) {
        const f = integer(Number(resource.slice(6)), 'frame', 0, current.data.frameCount - 1)
        return ordered(async () => {
          if (res.destroyed) return
          const n = current.nativeSurface
          if (!n || !route.startsWith(current.data.token + '/')) return reject()
          await n.player.seekFrame(f)
          send(res, 'application/octet-stream', Buffer.from(n.canvas.data()))
        })
      }
      const file = current.files.get(url.pathname)
      if (!file) return reject()
      send(res, mime[extname(file)] ?? 'application/octet-stream', readFileSync(file))
    }
    serve().catch((e) => send(res, plain, e instanceof Error ? e.message : 'Studio error', 400))
  })
  return {
    url: origin + base,
    async close() {
      const stopped = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await stopped
      await serial
      await dispose(current)
    },
  }
}
export type StudioProject = {
  name: string
  token: string
  quality: string
  variant?: string
  editions: string[]
  native: boolean
  fps: number
  frameCount: number
  width: number
  height: number
  shots: ReturnType<typeof analyze>['shots']
  previewOnly?: boolean
  cached: number
  still: number
}
