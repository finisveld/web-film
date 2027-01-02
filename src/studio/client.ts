import { mountStudio, markerPanel } from './shell.js'
import type { StudioProject } from '../studio.js'
import { byId } from './dom.js'
import { openStage, request } from './bridge.js'
import { mixer } from './audio.js'
import { transport, clamp, activeAt, type Transport } from './transport.js'
import { timelineView } from './timeline.js'
import { editor } from './editor.js'
import { isShortcut, type StudioEdits } from '../studio-runtime.js'

let timer = 0
function notice(s: string) {
  clearTimeout(timer)
  byId('status').textContent = s
  timer = window.setTimeout(() => {
    byId('status').textContent = ''
  }, 5200)
}
function fail(e: unknown) {
  clearTimeout(timer)
  byId('live').textContent = 'Error'
  byId('status').textContent = e instanceof Error ? e.message : String(e)
}
function shell() {
  const monitor = byId('monitor')
  byId('full').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await monitor.requestFullscreen()
  }
  const keys = byId<HTMLDialogElement>('keys')
  byId('help').onclick = () => keys.showModal()
  byId('dismiss').onclick = () => keys.close()
  for (const [button, panel, other] of [
    ['left', 'chapters', 'inspector'],
    ['right', 'inspector', 'chapters'],
  ] as const) {
    byId(button).onclick = byId(button + 'Close').onclick = () => {
      byId(other).classList.remove('shown')
      byId(panel).classList.toggle(matchMedia('(max-width:1000px)').matches ? 'shown' : 'collapsed')
    }
  }
  const split = byId('split')
  split.onpointerdown = (e) => {
    split.setPointerCapture(e.pointerId)
    split.onpointermove = (m) =>
      document.documentElement.style.setProperty(
        '--bottom',
        clamp(innerHeight - m.clientY, 134, innerHeight * 0.63) + 'px'
      )
    split.onlostpointercapture = () => {
      split.onpointermove = null
    }
  }
}
async function start() {
  shell()
  const p = await request<StudioProject>('project')
  document.title = p.name + ' · Web Film Studio'
  byId('name').textContent = p.name
  const slot = 'studio:' + p.token
  type Snapshot = {
    ms: number
    scene?: string
    local?: number
    speed: number
    playing: boolean
    saved: boolean
    zoom: number
    edits: StudioEdits
    revision?: string
    range: Transport['range']
    markers: number[]
  }
  const snapshot = JSON.parse(sessionStorage.getItem(slot) ?? 'null') as Snapshot | null
  const markers = snapshot?.markers ?? []
  let player: Transport,
    view: ReturnType<typeof timelineView>,
    inspector: ReturnType<typeof editor>,
    reloading = false
  function reload() {
    if (!player || reloading) return
    if (inspector.saving) {
      setTimeout(reload, 150)
      return
    }
    const scene = activeAt(stage.timeline.scenes, player.ms)
    const state: Snapshot = {
      ms: player.ms,
      scene: scene?.id,
      local: player.ms - (scene?.ms ?? 0),
      edits: inspector.edits,
      saved: inspector.saved,
      revision: p.revision,
      speed: +byId<HTMLSelectElement>('speed').value,
      playing: player.playing,
      zoom: view.zoom,
      range: player.range,
      markers,
    }
    sessionStorage.setItem(slot, JSON.stringify(state))
    reloading = true
    location.reload()
  }
  if (p.live) {
    const events = new EventSource(p.token + '/events')
    events.onmessage = () => {
      if (player) reload()
      else location.reload()
    }
    window.addEventListener('pagehide', () => events.close(), { once: true })
  }
  const stage = await openStage(p, {
    scroll: (ms) => {
      player?.scroll(ms)
      view?.ensureVisible(ms)
    },
    key: keyboard,
    reload,
  })
  if (!(stage.timeline.duration > 0) || !stage.timeline.scenes.length) throw Error('No playable scenes')
  const subscribers = new Set<(ms: number, playing: boolean) => void>()
  const audio = mixer(p, () => view?.paintViewport(), notice)
  player = transport(
    stage,
    p.fps,
    audio,
    (ms, playing) => {
      view?.update(ms, playing)
      inspector?.show(ms)
      for (const fn of subscribers) fn(ms, playing)
    },
    fail
  )
  const draft = snapshot && Object.keys(snapshot.edits).length ? snapshot.edits : undefined
  const canRestore =
    snapshot?.revision === p.revision && stage.edit && stage.timeline.scenes.some((s) => s.editable)
  inspector = editor(
    p,
    stage,
    player,
    audio,
    () => view.build(),
    notice,
    canRestore ? draft : undefined,
    recover
  )
  view = timelineView(player, audio, {
    timeline: () => stage.timeline,
    editing: inspector.editing,
    markers: () => markers,
    resize: (scene, key, value) => inspector.change(scene, { [key]: value }),
  })
  function toggleMarker(t: number) {
    const at = Math.round(t),
      i = markers.indexOf(at)
    if (i >= 0) markers.splice(i, 1)
    else {
      markers.push(at)
      markers.sort((a, b) => a - b)
    }
    drawMarkers()
    view.build()
  }
  const renderMarkers = markerPanel()
  function drawMarkers() {
    renderMarkers(
      [...markers],
      (ms) => {
        player.go(ms)
        view.ensureVisible(ms)
      },
      toggleMarker
    )
  }
  byId('marker').onclick = () => toggleMarker(player.ms)
  byId('copy').onclick = async () => {
    const url = new URL(location.href)
    url.search = '?ms=' + player.ms.toFixed(3)
    try {
      await navigator.clipboard.writeText(url.href)
      notice('Playhead link copied')
    } catch {
      window.prompt('Playhead link', url.href)
    }
  }
  function keyboard(e: KeyboardEvent) {
    if (
      !player ||
      !isShortcut(e) ||
      document.querySelector('dialog[open]') ||
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement ||
      e.target instanceof HTMLTextAreaElement
    )
      return
    e.preventDefault()
    const key = e.key.toLowerCase()
    if (e.ctrlKey || e.metaKey) {
      byId(key === 's' ? 'save' : key === 'y' || e.shiftKey ? 'redo' : 'undo').click()
      return
    }
    const dir = key === 'arrowup' || key === 'arrowleft' ? -1 : 1
    if (key === 'arrowup' || key === 'arrowdown') {
      const cues = e.shiftKey ? stage.timeline.chapters : stage.timeline.scenes
      const target =
        dir > 0 ? cues.find((c) => c.ms > player.ms + 0.01) : cues.findLast((c) => c.ms < player.ms - 0.01)
      player.go(target?.ms ?? (dir < 0 ? 0 : stage.timeline.duration))
    } else if (key === 'arrowleft' || key === 'arrowright') player.step(dir)
    else if (key === 'j' || key === 'l') player.shuttle(key === 'l' ? 1 : -1)
    else if (key === 'k') player.pause()
    else if (key === 'home' || key === 'end') player.go(key === 'home' ? 0 : stage.timeline.duration)
    else if (key === '`') document.body.classList.toggle('max')
    else {
      const action: Record<string, string> = {
        ' ': 'play',
        m: 'marker',
        i: 'in',
        o: 'out',
        '+': 'plus',
        '=': 'plus',
        '-': 'minus',
        '\\': 'fit',
      }
      if (action[key]) byId(action[key]).click()
    }
    view.ensureVisible(player.ms)
  }
  document.addEventListener('keydown', keyboard)
  window.addEventListener('beforeunload', (e) => {
    if (!reloading && inspector.dirty() && !inspector.saving) {
      e.preventDefault()
      e.returnValue = true
    }
  })
  const query = new URLSearchParams(location.search)
  const id = query.get('shot')
  const shot = stage.timeline.scenes.find((s) => s.id === id)
  if (id && !shot) throw Error('Unknown scene ' + id)
  const time = Number(query.get('ms') ?? (shot?.ms ?? 0) + (Number(query.get('frame') ?? 0) * 1000) / p.fps)
  byId('status').textContent = ''
  function recover() {
    if (!snapshot) return
    sessionStorage.setItem(slot + ':conflict', JSON.stringify(snapshot))
    const recovery = document.createElement('button')
    recovery.textContent = 'Source changed · Download draft'
    recovery.onclick = () => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(
        new Blob([JSON.stringify(snapshot.edits, null, 2)], { type: 'application/json' })
      )
      a.download = 'studio-edits.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    }
    byId('inspect').after(recovery)
  }
  if (draft && !canRestore) recover()
  else if (draft) notice('Unlock editing to restore your unsaved draft.')
  else if (snapshot?.saved && snapshot.revision === p.revision) notice('Changes saved. Editing locked.')
  const prior = stage.timeline.scenes.find((s) => s.id === snapshot?.scene)
  const range = snapshot?.range
  player.rangeTo(range?.start, range?.end, range?.loop ?? false)
  await player.seek(prior ? prior.ms + (snapshot?.local ?? 0) : (snapshot?.ms ?? time))
  sessionStorage.removeItem(slot)
  drawMarkers()
  if (snapshot) view.build(snapshot.zoom, player.ms, byId('tracks').clientWidth * 0.4)
  view.ensureVisible(player.ms)
  if (snapshot) {
    byId<HTMLSelectElement>('speed').value = String(snapshot.speed)
    if (snapshot.playing && !document.hidden) player.run(snapshot.speed)
  }
  const seek = async (ms: number) => {
    player.pause()
    await player.seek(ms)
    view.ensureVisible(ms)
  }
  Object.assign(window, {
    webFilm: {
      project: p,
      getTimeline: () => structuredClone(stage.timeline),
      play: player.run,
      pause: player.pause,
      seek,
      seekFrame: (n: number) => seek((n * 1000) / p.fps),
      get time() {
        return player.ms
      },
      get playing() {
        return player.playing
      },
      get editing() {
        return inspector.editing()
      },
      inspect: (id: string) => structuredClone(stage.timeline.scenes.find((s) => s.id === id)),
      edit: (edits: StudioEdits) => inspector.apply(edits),
      range: player.rangeTo,
      save: inspector.save,
      render: inspector.render,
      subscribe(fn: (ms: number, playing: boolean) => void) {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
      },
    },
  })
}
mountStudio(() => {
  start().catch(fail)
})
