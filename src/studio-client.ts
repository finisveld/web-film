import type { StudioProject } from './studio.js'
const byId = (id: string) => document.getElementById(id)!
const status = byId('status'),
  stage = byId('stage'),
  main = document.querySelector('main')!
const scrub = byId('scrub') as HTMLInputElement,
  shot = byId('shot') as HTMLSelectElement
const play = byId('play')
function error(e: unknown) {
  status.textContent = e instanceof Error ? e.message : String(e)
}
async function start() {
  const p: StudioProject = await (await fetch('project')).json()
  document.title = p.name + ' · Web Film'
  byId('name').textContent = p.name + ' / ' + p.quality
  byId('size').textContent = p.width + ' × ' + p.height + ' · ' + p.fps + ' fps'
  const canvas = document.createElement('canvas')
  const iframe = document.createElement('iframe')
  const screen = p.native ? canvas : iframe
  screen.width = p.width
  screen.height = p.height
  stage.append(screen)
  const resize = () => {
    const scale = Math.min(main.clientWidth / p.width, main.clientHeight / p.height)
    stage.style.width = p.width * scale + 'px'
    stage.style.height = p.height * scale + 'px'
    screen.style.transform = 'scale(' + scale + ')'
  }
  new ResizeObserver(resize).observe(main)
  resize()
  type Page = Window & { ready: Promise<void>; seek: (seconds: number) => Promise<void> }
  if (!p.native) {
    await new Promise<void>((ok) => {
      iframe.onload = () => ok()
      iframe.src = p.token + '/stage'
    })
    await (iframe.contentWindow as Page).ready
  }
  const shots = p.shots.length ? p.shots : [{ id: 'Film', start: 0, end: p.frameCount }]
  shots.forEach((s, i) =>
    shot.add(new Option(String(i + 1).padStart(2, '0') + '   ' + s.id, String(s.start)))
  )
  scrub.max = String(p.frameCount - 1)
  let frame = 0,
    next = 0,
    playing = false,
    active: Promise<void> | undefined
  async function paint() {
    do {
      frame = next
      if (p.native) {
        const r = await fetch(p.token + '/frame/' + frame)
        if (!r.ok) throw Error(await r.text())
        canvas
          .getContext('2d')!
          .putImageData(new ImageData(new Uint8ClampedArray(await r.arrayBuffer()), p.width, p.height), 0, 0)
      } else await (iframe.contentWindow as Page).seek(frame / p.fps)
      const scene = shots.find((s) => s.start <= frame && frame < s.end)
      shot.value = String(scene?.start ?? '')
      byId('clock').textContent =
        'f ' + frame + ' / ' + (p.frameCount - 1) + ' · ' + (frame / p.fps).toFixed(3) + 's'
      stage.dataset.frame = String(frame)
      status.textContent = ''
    } while (next !== frame)
  }
  function seek(n: number) {
    next = Math.min(p.frameCount - 1, Math.max(0, Math.round(n)))
    scrub.value = String(next)
    active ??= paint().finally(() => (active = undefined))
    return active
  }
  function stop() {
    playing = false
    play.textContent = 'Play'
  }
  function go(n: number) {
    stop()
    seek(n).catch(error)
  }
  function toggle() {
    if (playing) return stop()
    const initial = frame === p.frameCount - 1 ? 0 : frame,
      startTime = performance.now()
    playing = true
    play.textContent = 'Pause'
    function tick() {
      if (!playing) return
      const n = initial + Math.floor(((performance.now() - startTime) * p.fps) / 1000)
      if (n !== next)
        seek(n).catch((e) => {
          stop()
          error(e)
        })
      if (n >= p.frameCount - 1) return stop()
      requestAnimationFrame(tick)
    }
    tick()
  }
  play.onclick = toggle
  scrub.oninput = () => go(Number(scrub.value))
  shot.onchange = () => go(Number(shot.value))
  byId('prev').onclick = () => go(next - 1)
  byId('next').onclick = () => go(next + 1)
  document.onkeydown = (e) => {
    if (e.target instanceof HTMLSelectElement) return
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      go(next + (e.key === 'ArrowLeft' ? -1 : 1))
    }
    if (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault()
      toggle()
    }
  }
  const requested = Number(new URLSearchParams(location.search).get('frame') ?? 0)
  await seek(Number.isSafeInteger(requested) ? requested : 0)
  Object.assign(window, { webFilm: { seekFrame: seek, project: p } })
}
start().catch(error)
