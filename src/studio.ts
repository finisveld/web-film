import { createServer, type IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve, relative, extname, dirname, sep } from 'node:path'
import { once } from 'node:events'
import { analyze } from './report.js'
import { stage } from './page.js'
import { integer, type Film } from './plan.js'
import type { Options } from './profile.js'
import { studioHtml } from './studio-theme.js'
import { createLive } from './studio-live.js'
import { streamAudio } from './studio-media.js'
import type { StudioConfig, StudioEdits } from './studio-runtime.js'

export interface StudioOptions extends Options {
  variant?: string
  port?: number
  render?: StudioConfig['render']
}

export interface StudioProject {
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
  live: boolean
  liveUrl?: string
  audio: { label: string; url: string; peaks: string }[]
  sources: string[]
  revision?: string
  editable: boolean
  canRender: boolean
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

const liveStage =
  '<!doctype html><meta charset="utf-8"><style>body{margin:0;overflow:hidden}</style>' +
  '<link rel="stylesheet" href="./live.css"><body><script>window.ready=import("./live.js")</script>'

async function requestData(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024 * 1024) throw Error('Studio request exceeds one MiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as {
    source?: string
    editSession?: string
    revision?: string
    edits?: StudioEdits
    from?: number
    to?: number
  }
}

// Compatibility path for projects whose only entry is a capture configuration.
async function captureView(film: Film, options: StudioOptions, dir: string, assets: string) {
  const info = analyze(film, {}, { ...options, quality: options.quality ?? 'preview' })
  const files = new Map<string, string>()
  const url = (name: string) => {
    const path = resolve(dir, name)
    const inside = relative(dirname(resolve(dir, film.entry)), path)
      .split(sep)
      .join('/')
    const target =
      inside.startsWith('..') || inside.includes(':') ? 'external/' + randomUUID() + extname(path) : inside
    const link = new URL(target.split('/').map(encodeURIComponent).join('/'), assets)
    files.set(link.pathname, path)
    return link
  }
  const native = film.backend === 'canvas'
  const surface = native ? await (await import('./canvas.js')).surface(film, dir) : undefined
  if (!native) {
    for (const path of [...(film.inputs ?? []), ...(film.shots ?? []).flatMap((s) => s.inputs ?? [])])
      if (mime[extname(path)]) url(path)
  }
  const html = native
    ? ''
    : stage(film, dir, [{ start: 0, end: film.frameCount, source: 0, shots: [] }], film.frameCount, url)
  return { info, surface, files, html }
}

export async function serveStudio(input: Film | StudioConfig, options: StudioOptions = {}) {
  if (!input || typeof input !== 'object') throw Error('Expected a film or a Studio configuration')
  const dir = resolve(options.dir ?? '.')
  const base = '/' + randomUUID() + '/'
  const token = randomUUID(),
    prefix = token + '/'
  const server = createServer()
  const config = 'frameCount' in input ? undefined : input
  const render = config?.render ?? options.render
  const controller = new AbortController()
  // Each confirmed tab gets its own single-save permission, separate from
  // the shared project URL. A read-only client never receives one.
  const editSessions = new Set<string>()
  let job: Promise<unknown> | undefined
  let capture: Awaited<ReturnType<typeof captureView>> | undefined
  let live: ReturnType<typeof createLive> | undefined
  let serial: Promise<unknown> = Promise.resolve()
  function ordered(fn: () => Promise<void>) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }
  async function shutdown() {
    controller.abort()
    live?.close()
    if (server.listening) {
      const stopped = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await stopped
    }
    await serial
    await job?.catch(() => {})
    const n = capture?.surface
    try {
      await n?.player.close()
    } finally {
      await n?.canvas.dispose?.()
      await config?.close?.()
    }
  }
  let host: string, origin: string, initialRevision: string
  try {
    const port = integer(options.port ?? 0, 'port', 0, 65535)
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Cannot open Studio')
    host = '127.0.0.1:' + address.port
    origin = 'http://' + host
    if ('frameCount' in input) {
      capture = await captureView(input, options, dir, origin + base + prefix + 'assets/')
      initialRevision = capture.info.revision
    } else {
      live = createLive(input, dir)
      initialRevision = live.revision
    }
  } catch (error) {
    await shutdown()
    throw error
  }
  const film = 'frameCount' in input ? input : undefined
  function project(): StudioProject {
    return {
      name: input.name ?? 'Film',
      token,
      quality: options.quality ?? 'preview',
      variant: options.variant ?? film?.editions?.[0],
      editions: film?.editions ?? [],
      native: !!capture?.surface,
      fps: input.fps,
      frameCount: film?.frameCount ?? 0,
      width: input.width,
      height: input.height,
      shots: capture?.info.shots ?? [],
      previewOnly: film?.previewOnly,
      cached: capture?.info.cachedFrames ?? 0,
      still: capture?.info.repeatedFrames ?? 0,
      live: !!live,
      liveUrl: live?.liveUrl,
      audio:
        live?.audio.map(({ label }, i) => ({
          label,
          url: prefix + 'audio/' + i,
          peaks: prefix + 'peaks/' + i,
        })) ?? [],
      sources: live?.sources ?? [],
      revision: live?.revision ?? initialRevision,
      editable: !!live?.editable,
      canRender: !!render,
    }
  }
  server.on('request', (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    function send(type: string, body: Uint8Array | string, code = 200) {
      res.writeHead(code, { 'Content-Type': type })
      res.end(body)
    }
    const plain = 'text/plain; charset=utf-8'
    const reject = () => send(plain, 'Not found', 404)
    const json = (value: unknown) => send(mime['.json']!, JSON.stringify(value))
    // A save must never race with the preparation or sampling of a review.
    async function run(action: () => Promise<void>) {
      if (job || controller.signal.aborted)
        return send(plain, 'Studio is busy. Try again after the current job.', 409)
      job = action()
      try {
        await job
      } finally {
        job = undefined
      }
    }
    async function serve() {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== origin) ||
        !req.url?.startsWith(base) ||
        req.headers['sec-fetch-site'] === 'cross-site'
      )
        return reject()
      const url = new URL(req.url, origin)
      if (url.origin !== origin || !url.pathname.startsWith(base)) return reject()
      const route = url.pathname.slice(base.length)
      if (req.method === 'POST') {
        if (
          req.headers.origin !== origin ||
          req.headers['content-type']?.split(';')[0] !== 'application/json'
        )
          return reject()
        if (route === prefix + 'render' && render) {
          const data = await requestData(req)
          const limit = film?.frameCount ?? 100_000_000
          const from = integer(data.from!, 'from', 0, limit - 1)
          const to = integer(data.to!, 'to', from + 1, limit)
          return run(async () => {
            if (data.revision !== undefined && data.revision !== (live?.revision ?? initialRevision))
              return send(plain, 'Project changed. Reload before rendering.', 409)
            await config?.beforeRender?.(controller.signal)
            controller.signal.throwIfAborted()
            json({ output: await render(from, to, controller.signal) })
          })
        }
        if (!live) return reject()
        if (route === prefix + 'unlock' && live.editable) {
          const { revision } = await requestData(req)
          if (revision !== live.revision) return send(plain, 'Project changed. Reload before editing.', 409)
          const editSession = randomUUID()
          editSessions.add(editSession)
          return json({ editSession })
        }
        if (route === prefix + 'lock' && live.editable) {
          const { editSession } = await requestData(req)
          if (editSession) editSessions.delete(editSession)
          return json({ locked: true })
        }
        if (route === prefix + 'save' && live.editable) {
          const { edits, revision, editSession } = await requestData(req)
          if (!edits || typeof edits !== 'object' || Array.isArray(edits) || typeof revision !== 'string')
            throw Error('Expected edits and a revision')
          if (!editSession || !editSessions.has(editSession))
            return send(plain, 'Unlock editing before saving.', 423)
          const target = live
          return run(async () => {
            if (target.revision !== revision)
              return send(plain, 'Project changed. Reload before saving.', 409)
            const saved = await target.save(edits, revision)
            editSessions.delete(editSession)
            json({ revision: saved })
          })
        }
        if (route === prefix + 'open') {
          const { source } = await requestData(req)
          if (typeof source !== 'string') throw Error('Expected a project source')
          await live.open(source)
          return json({ opened: true })
        }
        return reject()
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return reject()
      if (route === '') return send(mime['.html']!, studioHtml)
      if (route === 'project') return json(project())
      if (route === 'studio.css')
        return send(mime['.css']!, readFileSync(new URL('./studio.css', import.meta.url)))
      if (route === 'ui.js') {
        return send(mime['.js']!, readFileSync(new URL('./studio-client.js', import.meta.url)))
      }
      if (!route.startsWith(prefix)) return reject()
      const resource = route.slice(prefix.length)
      if (live) {
        if (resource === 'events' && req.method === 'GET') return live.subscribe(res)
        if (!live.liveUrl) {
          if (resource === 'stage') return send(mime['.html']!, liveStage)
          if (resource === 'live.js') return send(mime['.js']!, (await live.compile()).js)
          if (resource === 'live.css') return send(mime['.css']!, (await live.compile()).css ?? '')
        }
        const media = /^(audio|peaks)\/(\d+)$/.exec(resource)
        if (media) {
          const audio = live.audio[Number(media[2])]
          if (!audio) return reject()
          const path = resolve(dir, audio.file)
          if (media[1] === 'peaks') return json(await live.media.read(path))
          return streamAudio(path, req.headers.range, res, req.method === 'HEAD')
        }
        return reject()
      }
      if (!capture || !film) return reject()
      if (resource === 'stage') return send(mime['.html']!, capture.html)
      const surface = capture.surface
      if (resource.startsWith('frame/') && surface) {
        const f = integer(Number(resource.slice(6)), 'frame', 0, film.frameCount - 1)
        return ordered(async () => {
          if (res.destroyed) return
          await surface.player.seekFrame(f)
          send('application/octet-stream', Buffer.from(surface.canvas.data()))
        })
      }
      const file = capture.files.get(url.pathname)
      if (!file) return reject()
      send(mime[extname(file)] ?? 'application/octet-stream', readFileSync(file))
    }
    serve().catch((error) => {
      if (res.destroyed) return
      if (res.headersSent) return res.destroy()
      send(plain, error instanceof Error ? error.message : 'Studio error', 400)
    })
  })
  let stopped: Promise<void> | undefined
  return { url: origin + base, initialRevision, close: () => (stopped ??= shutdown()) }
}
