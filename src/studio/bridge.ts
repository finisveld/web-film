import type { StudioProject } from '../studio.js'
import { channel, type StudioRuntime, type StudioTimeline, type StudioEdits } from '../studio-runtime.js'
import { byId } from './dom.js'

export async function request<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(
    url,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  )
  if (!r.ok) throw Error(await r.text())
  return r.json()
}
export interface Stage {
  timeline: StudioTimeline
  seek: (ms: number) => Promise<void>
  edit?: (edits: StudioEdits) => Promise<StudioTimeline>
}
type Callbacks = { scroll: (ms: number) => void; key: (e: KeyboardEvent) => void; reload: () => void }
async function remote(target: Window, origin: string, cb: Callbacks): Promise<Stage> {
  let serial = 0
  const calls = new Map<number, { ok: (v: StudioTimeline) => void; fail: (e: Error) => void }>()
  let active: MessagePort
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(retry)
      active.close()
      reject(Error('Reader did not connect to Studio. Check the development page.'))
    }, 20000)
    function connect() {
      const { port1, port2 } = new MessageChannel()
      active?.close()
      active = port1
      port1.onmessage = ({ data }) => {
        if (data.type === 'connected') {
          clearInterval(retry)
          clearTimeout(timer)
          resolve()
          return
        }
        if (data.type === 'scroll') {
          cb.scroll(data.ms)
          return
        }
        if (data.type === 'key') {
          cb.key(new KeyboardEvent('keydown', data))
          return
        }
        const call = calls.get(data.id)
        if (!call) return
        calls.delete(data.id)
        if (data.error) call.fail(Error(data.error))
        else call.ok(data.value)
      }
      target.postMessage(channel, origin, [port2])
    }
    const retry = setInterval(connect, 300)
    connect()
  })
  function rpc(method: string, value?: unknown) {
    return new Promise<StudioTimeline>((ok, fail) => {
      const id = ++serial
      const timer = setTimeout(() => {
        calls.delete(id)
        fail(Error('Reader timed out'))
      }, 10000)
      calls.set(id, {
        ok: (v) => {
          clearTimeout(timer)
          ok(v)
        },
        fail: (e) => {
          clearTimeout(timer)
          fail(e)
        },
      })
      active.postMessage({ id, method, value })
    })
  }
  return {
    timeline: await rpc('timeline'),
    seek: async (ms) => {
      await rpc('seek', ms)
    },
    edit: (edits) => rpc('edit', edits),
  }
}

export async function openStage(p: StudioProject, cb: Callbacks): Promise<Stage> {
  const stage = byId('stage'),
    main = stage.parentElement!
  const iframe = document.createElement('iframe'),
    canvas = document.createElement('canvas')
  const screen = p.native ? canvas : iframe
  screen.width = p.width
  screen.height = p.height
  iframe.title = p.name
  const resize = () => {
    const s = Math.min((main.clientWidth - 16) / p.width, (main.clientHeight - 16) / p.height)
    stage.style.width = p.width * s + 'px'
    stage.style.height = p.height * s + 'px'
    screen.style.transform = 'scale(' + s + ')'
  }
  new ResizeObserver(resize).observe(main)
  resize()
  let draw: (frame: number) => Promise<void>
  if (p.native) {
    stage.append(canvas)
    draw = async (frame) => {
      const r = await fetch(p.token + '/frame/' + frame)
      if (!r.ok) throw Error(await r.text())
      canvas
        .getContext('2d')!
        .putImageData(new ImageData(new Uint8ClampedArray(await r.arrayBuffer()), p.width, p.height), 0, 0)
    }
  } else {
    await new Promise<void>((ok) => {
      iframe.onload = () => {
        iframe.onload = cb.reload
        ok()
      }
      iframe.src = p.liveUrl ?? p.token + '/stage'
      stage.append(iframe)
    })
    const page = iframe.contentWindow as Window & {
      ready: Promise<void>
      filmStudio: StudioRuntime
      seek: (seconds: number) => Promise<void>
    }
    if (p.liveUrl) return remote(page, new URL(p.liveUrl).origin, cb)
    await page.ready
    if (p.live) {
      const runtime = page.filmStudio
      if (!runtime) throw Error('Missing window.filmStudio in browser entry')
      runtime.subscribe?.(cb.scroll)
      page.addEventListener('keydown', cb.key)
      window.addEventListener('pagehide', () => runtime.dispose?.(), { once: true })
      return {
        timeline: runtime.timeline(),
        seek: async (ms) => runtime.seek(ms),
        edit: runtime.edit
          ? async (e) => {
              await runtime.edit!(e)
              return runtime.timeline()
            }
          : undefined,
      }
    }
    iframe.style.pointerEvents = 'none'
    draw = (frame) => page.seek(frame / p.fps)
  }
  const scale = 1000 / p.fps
  const scenes = (p.shots.length ? p.shots : [{ id: p.name, start: 0, end: p.frameCount }]).map((s) => ({
    id: s.id,
    label: s.id,
    ms: s.start * scale,
    hold: (s.end - s.start) * scale,
    travel: 0,
  }))
  return {
    timeline: { duration: p.frameCount * scale, scenes, chapters: [] },
    seek: (ms) => draw(Math.min(p.frameCount - 1, Math.floor(ms / scale + 1e-7))),
  }
}
