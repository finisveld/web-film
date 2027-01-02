import { byId } from './dom.js'
import { treeView, type LaneIcon } from './tree.js'
import { SlidersHorizontal, List, Film, Video, Diamond, Volume2, type LucideIcon } from 'lucide-react'
import type { StudioScene, StudioTimeline } from '../studio-runtime.js'
import { activeAt, clamp, pad, stamp, type Transport } from './transport.js'
import type { Mixer } from './audio.js'

function node(parent: HTMLElement, cls: string, text = '') {
  const n = document.createElement('div')
  n.className = cls
  n.textContent = text
  parent.append(n)
  return n
}
interface Events {
  timeline: () => StudioTimeline
  editing: () => boolean
  resize: (scene: StudioScene, key: 'hold' | 'travel', value: number) => void
  markers: () => number[]
}
export function timelineView(player: Transport, mix: Mixer, events: Events) {
  const viewport = byId('tracks'),
    sheet = byId('sheet'),
    zoom = byId<HTMLInputElement>('zoom')
  let width = 1,
    gutter = 0,
    visible = 1,
    scale = 1,
    snap = true,
    step = 1000,
    lastTick = -1
  let needle: HTMLElement, ruler: HTMLElement, readout: HTMLElement, selection: HTMLElement
  let waves: { canvas: HTMLCanvasElement; track: Mixer['tracks'][number] }[] = []
  let segments: { node: HTMLElement; start: number; end: number }[] = []
  let anchors: number[] = []
  let currentChapter = '',
    currentScene = ''
  let icons: LaneIcon[] = []
  const folded = new Set<string>()
  const tree = treeView(
    (t) => {
      player.go(t)
      ensureVisible(t)
    },
    focus,
    mix.gain
  )
  const px = (ms: number) => ms * scale
  const maxZoom = () => Math.max(1, Math.min(6000000, events.timeline().duration * 2) / visible)
  const ratio = () => maxZoom() ** (+zoom.value / 100)
  function focus(a: number, b: number) {
    build(events.timeline().duration / Math.max(1, b - a), a, 0)
    viewport.scrollLeft = px(a)
  }
  function lane(label: string, shape: LucideIcon, track?: Mixer['tracks'][number]) {
    const row = node(sheet, 'lane'),
      head = node(row, 'head')
    const host = document.createElement('span')
    host.style.display = 'contents'
    head.append(host)
    icons.push({ node: host, shape, track })
    const text = document.createElement('span')
    text.className = 'cropped'
    text.textContent = label
    head.title = label
    if (label) {
      const collapse = document.createElement('button')
      collapse.className = 'fold'
      const key = icons.length + '-' + label
      const sync = () => {
        const hidden = folded.has(key)
        row.classList.toggle('folded', hidden)
        collapse.setAttribute('aria-expanded', String(!hidden))
        collapse.title = (hidden ? 'Expand ' : 'Collapse ') + label
      }
      collapse.append(text)
      head.append(collapse)
      collapse.onclick = () => {
        if (folded.has(key)) folded.delete(key)
        else folded.add(key)
        sync()
        requestAnimationFrame(paintViewport)
      }
      sync()
    }
    return node(row, 'rail')
  }
  function clip(
    rail: HTMLElement,
    start: number,
    end: number,
    label: string,
    kind: string,
    scene?: StudioScene
  ) {
    if (end <= start) return
    const b = document.createElement('button')
    const w = px(end - start)
    b.className = 'clip ' + kind + (w < 25 ? ' thin' : '')
    b.title = label + ' · ' + stamp(start) + ' – ' + stamp(end)
    b.setAttribute('aria-label', b.title)
    b.style.left = px(start) + 'px'
    b.style.width = Math.max(0.5, w) + 'px'
    const caption = document.createTextNode(
      w < 25 ? '' : w < 63 && kind === 'chapter' ? label.slice(0, 2) : label
    )
    b.append(caption)
    b.onclick = (e) => {
      if (!e.detail) player.go(start)
    }
    b.ondblclick = () => {
      player.go(start)
      focus(start, end)
    }
    b.dataset.start = String(start)
    if (events.editing() && scene?.editable && w > 20) {
      const edge = document.createElement('span')
      edge.className = 'edge'
      edge.title = 'Drag to adjust ' + (kind === 'camera' ? 'travel' : 'hold')
      edge.onpointerdown = (e) => {
        e.stopPropagation()
        e.preventDefault()
        player.pause()
        const key = kind === 'camera' ? 'travel' : 'hold'
        edge.setPointerCapture(e.pointerId)
        b.style.zIndex = '2'
        let delta = 0
        edge.onpointermove = (m) => {
          delta = Math.max(
            -scene[key] + (key === 'hold' ? 1 : 0),
            Math.round((m.clientX - e.clientX) / scale)
          )
          b.style.width = Math.max(2, w + px(delta)) + 'px'
          caption.data = scene[key] + delta + ' ms'
        }
        const finish = (commit: boolean) => {
          b.style.zIndex = ''
          edge.onpointermove = null
          b.style.width = w + 'px'
          caption.data = label
          if (commit && delta) events.resize(scene, key, scene[key] + delta)
        }
        edge.onpointerup = () => finish(true)
        edge.onpointercancel = () => finish(false)
      }
      b.append(edge)
    }
    if (kind === 'chapter' || kind === 'scene') segments.push({ node: b, start, end })
    rail.append(b)
    anchors.push(start, end)
  }
  function point(rail: HTMLElement, ms: number, label: string) {
    const b = document.createElement('button')
    b.className = 'point'
    b.title = stamp(ms) + ' · ' + label
    b.setAttribute('aria-label', b.title)
    b.style.left = px(ms) + 'px'
    b.dataset.start = String(ms)
    b.onclick = (e) => {
      if (!e.detail) player.go(ms)
    }
    rail.append(b)
    anchors.push(ms)
  }
  function build(z = ratio(), origin = player.ms, x = px(origin) - viewport.scrollLeft) {
    const data = events.timeline()
    segments = []
    anchors = []
    waves = []
    icons = []
    sheet.replaceChildren()
    ruler = lane('', SlidersHorizontal)
    ruler.id = 'ruler'
    readout = ruler.previousElementSibling as HTMLElement
    gutter = readout.offsetWidth
    visible = Math.max(80, viewport.clientWidth - gutter)
    z = clamp(z, 1, maxZoom())
    width = Math.round(visible * z)
    scale = width / data.duration
    sheet.style.width = width + gutter + 'px'
    zoom.value = String(maxZoom() === 1 ? 0 : (Math.log(z) / Math.log(maxZoom())) * 100)
    const ticks = [
      1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000,
      600000,
    ]
    step = ticks.find((ms) => px(ms) >= (ms < 1000 ? 88 : 66)) ?? Math.ceil(90 / scale)
    lastTick = -1
    sheet.style.setProperty('--tick', px(step) + 'px')
    if (data.chapters.length) {
      const rail = lane('Chapters', List)
      data.chapters.forEach((s, i) =>
        clip(rail, s.ms, data.chapters[i + 1]?.ms ?? data.duration, pad(i + 1) + '  ' + s.label, 'chapter')
      )
    }
    const scenes = lane('Scenes', Film)
    data.scenes.forEach((s) => clip(scenes, s.ms, s.ms + s.hold + s.travel, s.label, 'scene', s))
    if (data.scenes.some((s) => s.travel)) {
      const camera = lane('Camera', Video)
      for (const s of data.scenes)
        clip(camera, s.ms + s.hold, s.ms + s.hold + s.travel, s.id + ' · ' + s.travel + ' ms', 'camera', s)
    }
    for (const t of data.tracks ?? []) {
      if (!t.items.length) continue
      const rail = lane(t.label, Diamond)
      for (const item of t.items) {
        if (item.end !== undefined) clip(rail, item.ms, item.end, item.label, 'event')
        else point(rail, item.ms, item.label)
      }
    }
    if (data.scenes.some((s) => s.parameters)) {
      const rail = lane('Keyframes', Diamond)
      for (const s of data.scenes)
        for (const [key, param] of Object.entries(s.parameters ?? {}))
          for (const k of param.keys ?? []) point(rail, s.ms + k.ms, key + ' ' + k.value)
    }
    for (const track of mix.tracks) {
      const row = lane(track.label, Volume2, track)
      const canvas = document.createElement('canvas')
      canvas.className = 'wave'
      row.append(canvas)
      waves.push({ canvas, track })
    }
    for (const ms of events.markers()) point(ruler, ms, 'Marker')
    selection = node(ruler, 'selection')
    needle = node(sheet, '')
    needle.id = 'needle'
    viewport.scrollLeft = px(origin) - clamp(x, 0, visible)
    paintViewport()
    update(player.ms, false, true)
  }
  function paintViewport() {
    if (!ruler) return
    const left = viewport.scrollLeft
    const start = Math.floor(left / px(step))
    if (start !== lastTick) {
      lastTick = start
      ruler.querySelectorAll('.tick').forEach((n) => n.remove())
      for (let i = start; i < start + Math.ceil(visible / px(step)) + 2; i++) {
        if (px(i * step) > width - 54) break
        const tick = node(ruler, 'tick', stamp(i * step, step < 1000))
        tick.style.left = px(i * step) + 'px'
      }
    }
    for (const { canvas, track } of waves) {
      canvas.style.left = left + 'px'
      canvas.width = visible
      canvas.height = canvas.parentElement!.offsetHeight
      const ctx = canvas.getContext('2d')!,
        samples = track.points,
        h = canvas.height
      ctx.fillStyle = '#64bf8c'
      for (let x = 0; x < visible; x++) {
        const a = Math.floor((left + x) / scale / 20),
          b = Math.ceil((left + x + 1) / scale / 20)
        let peak = 0
        for (let i = a; i < b && i < samples.length; i++) peak = Math.max(peak, samples[i]!)
        const size = Math.max(1, peak * h * 0.92)
        if (samples.length) ctx.fillRect(x, (h - size) / 2, 1, size)
      }
    }
    needle.hidden = px(player.ms) < left
  }
  function ensureVisible(t: number) {
    if (px(t) < viewport.scrollLeft || px(t) > viewport.scrollLeft + visible - 1)
      viewport.scrollLeft = px(t) - visible * 0.2
  }
  function update(ms: number, playing: boolean, force = false) {
    if (!needle) return
    if (playing) ensureVisible(ms)
    needle.hidden = px(ms) < viewport.scrollLeft
    needle.style.left = Math.min(gutter + width - 2, gutter + px(ms)) + 'px'
    readout.textContent = stamp(ms)
    const data = events.timeline()
    const { start, end } = player.range
    selection.hidden = start === undefined && end === undefined
    selection.style.left = px(start ?? 0) + 'px'
    selection.style.width = px((end ?? data.duration) - (start ?? 0)) + 'px'
    const chapter = activeAt(data.chapters, ms)?.id ?? '',
      scene = activeAt(data.scenes, ms)?.id ?? ''
    if (force || currentChapter !== chapter || currentScene !== scene) {
      currentScene = scene
      currentChapter = chapter
      tree(data, scene, chapter, icons.slice(1))
      for (const s of segments)
        s.node.classList.toggle(
          'active',
          ms >= s.start && (ms < s.end || (ms === data.duration && s.end === ms))
        )
    }
  }
  viewport.onscroll = paintViewport
  viewport.onpointerdown = (e) => {
    if (e.button !== 0 || !(e.target instanceof Element) || !e.target.closest('.rail')) return
    e.preventDefault()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const initial = e.target.closest<HTMLElement>('[data-start]')?.dataset.start
    const rect = viewport.getBoundingClientRect()
    const time = (x: number, bypass: boolean) => {
      let t = clamp((x - rect.left - gutter + viewport.scrollLeft) / scale, 0, events.timeline().duration)
      if (snap && !bypass) {
        let d = 6 / scale
        for (const a of anchors)
          if (Math.abs(a - t) < d) {
            d = Math.abs(a - t)
            t = a
          }
      }
      return t
    }
    if (e.target instanceof HTMLElement) e.target.setPointerCapture(e.pointerId)
    player.pause()
    let drag = false
    const move = (m: PointerEvent) => {
      if (!drag && Math.abs(m.clientX - e.clientX) < 3) return
      drag = true
      player.go(time(m.clientX, m.altKey))
    }
    const done = (m: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', done)
      window.removeEventListener('pointercancel', done)
      if (!drag && initial !== undefined && m.type === 'pointerup') player.go(+initial)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', done)
    window.addEventListener('pointercancel', done)
    if (initial === undefined) player.go(time(e.clientX, e.altKey))
  }
  viewport.addEventListener(
    'wheel',
    (e) => {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
      if (e.target instanceof Element && e.target.closest('.head')) return
      e.preventDefault()
      const x = clamp(e.clientX - viewport.getBoundingClientRect().left - gutter, 0, visible)
      build(ratio() * (e.deltaY > 0 ? 0.8 : 1.25), (x + viewport.scrollLeft) / scale, x)
    },
    { passive: false }
  )
  byId('snap').setAttribute('aria-pressed', String(snap))
  byId('snap').onclick = () => {
    snap = !snap
    byId('snap').setAttribute('aria-pressed', String(snap))
  }
  const zoomTo = (z: number) => build(z, player.ms, visible / 2)
  byId('fit').onclick = () => zoomTo(1)
  byId('minus').onclick = () => zoomTo(ratio() / 1.6)
  byId('plus').onclick = () => zoomTo(ratio() * 1.6)
  zoom.oninput = () => zoomTo(ratio())
  new ResizeObserver(() => build()).observe(viewport)
  build(1)
  return {
    build,
    update,
    ensureVisible,
    focus,
    paintViewport,
    get zoom() {
      return ratio()
    },
  }
}
