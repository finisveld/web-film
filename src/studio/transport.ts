import type { Stage } from './bridge.js'
import type { Mixer } from './audio.js'
import { byId } from './dom.js'

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
export const pad = (v: number) => String(v).padStart(2, '0')
export function stamp(ms: number, precise = true) {
  const n = Math.round(ms)
  return (
    pad(Math.floor(n / 60000)) +
    ':' +
    pad(Math.floor(n / 1000) % 60) +
    (precise ? '.' + String(n % 1000).padStart(3, '0') : '')
  )
}
export function parseTime(raw: string) {
  const s = raw.trim()
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(s)) return NaN
  return s.split(':').reduce((v, x) => v * 60 + Number(x), 0) * 1000
}
export function activeAt<T extends { ms: number }>(list: readonly T[], ms: number) {
  return list.findLast((s) => s.ms <= ms)
}

/** Only a completed sample is presented. Discard stale targets while a sample is in flight. */
export function sampler(render: (ms: number) => Promise<void>) {
  let target = 0,
    active: Promise<void> | undefined
  async function drain() {
    try {
      for (;;) {
        const t = target
        await render(t)
        if (t === target) break
      }
    } finally {
      active = undefined
    }
  }
  return (ms: number) => {
    target = ms
    return (active ??= drain())
  }
}

export function transport(
  stage: Stage,
  fps: number,
  audio: Mixer,
  update: (ms: number, playing: boolean) => void,
  fail: (e: unknown) => void
) {
  let ms = 0,
    running = false,
    origin = 0,
    base = 0,
    rate = 1,
    raf = 0,
    loop = false,
    start: number | undefined,
    end: number | undefined
  let lastPerf = 0,
    count = 0,
    missed = 0,
    prev = -1,
    manual = 0
  const clock = byId<HTMLInputElement>('clock'),
    speed = byId<HTMLSelectElement>('speed'),
    play = byId('play'),
    meter = byId('fps')
  const render = sampler(async (t) => {
    const epoch = manual
    await stage.seek(t)
    if (epoch !== manual) return
    byId('stage').dataset.frame = String(
      Math.min(Math.ceil((stage.timeline.duration * fps) / 1000) - 1, Math.floor((t * fps) / 1000 + 1e-7))
    )
    if (running) {
      const now = performance.now()
      count++
      const frame = Math.floor((t * fps) / 1000)
      if (prev >= 0 && rate === 1 && frame > prev + 1) missed += frame - prev - 1
      prev = frame
      if (now - lastPerf >= 700) {
        meter.textContent = Math.round((count * 1000) / (now - lastPerf)) + ' fps · ' + missed + ' skipped'
        lastPerf = now
        count = 0
      }
    }
  })
  function ui() {
    if (document.activeElement !== clock) clock.value = stamp(ms)
    update(ms, running)
  }
  function seek(t: number) {
    if (!Number.isFinite(t)) throw Error('Invalid time')
    ms = clamp(t, 0, stage.timeline.duration)
    ui()
    return render(ms)
  }
  function pause() {
    const changed = running
    cancelAnimationFrame(raf)
    audio.pause()
    running = false
    play.classList.remove('alternate')
    play.title = 'Play (Space)'
    play.setAttribute('aria-label', play.title)
    meter.textContent = fps + ' fps grid'
    if (changed) update(ms, false)
  }
  function error(e: unknown) {
    pause()
    fail(e)
  }
  function go(t: number) {
    pause()
    void seek(t).catch(error)
  }
  function bounds() {
    return [
      loop ? (start ?? 0) : 0,
      loop ? (end ?? stage.timeline.duration) : stage.timeline.duration,
    ] as const
  }
  function reset(t: number) {
    base = t
    origin = performance.now()
    prev = -1
    audio.play(t, rate)
  }
  function tick(now: number) {
    if (!running) return
    const [a, b] = bounds()
    const sound = rate > 0 ? audio.time() : undefined
    let t = sound ?? base + Math.max(0, now - origin) * rate
    if (sound !== undefined) {
      origin = now
      base = sound
    }
    if ((rate > 0 && t >= b) || (rate < 0 && t <= a)) {
      if (!loop) {
        go(rate > 0 ? b : a)
        return
      }
      t = rate > 0 ? a : Math.max(a, b - 1000 / fps)
      reset(t)
    }
    void seek(t).catch(error)
    raf = requestAnimationFrame(tick)
  }
  function run(r = +speed.value) {
    pause()
    if (!Array.from(speed.options).some((o) => +o.value === r)) throw Error('Unsupported playback rate')
    rate = r
    speed.value = String(r)
    const [a, b] = bounds()
    if (ms < a || ms >= b || (rate < 0 && ms === a)) ms = rate > 0 ? a : Math.max(a, b - 1000 / fps)
    count = missed = 0
    lastPerf = performance.now()
    running = true
    play.classList.add('alternate')
    play.title = 'Pause (Space)'
    play.setAttribute('aria-label', play.title)
    reset(ms)
    raf = requestAnimationFrame(tick)
  }
  function step(d: number) {
    const f = (ms * fps) / 1000
    go(
      (clamp(
        d > 0 ? Math.floor(f + 1e-7) + 1 : Math.ceil(f - 1e-7) - 1,
        0,
        Math.ceil((stage.timeline.duration * fps) / 1000) - 1
      ) *
        1000) /
        fps
    )
  }
  function range(a?: number, b?: number, enabled = loop) {
    const duration = stage.timeline.duration
    start = a !== undefined && a >= 0 && a < duration ? a : undefined
    end = b !== undefined && b > 0 && b <= duration ? b : undefined
    if (start !== undefined && end !== undefined && start >= end) end = undefined
    loop = enabled
    byId('rangeText').textContent =
      start !== undefined || end !== undefined ? stamp(start ?? 0) + ' – ' + stamp(end ?? duration) : ''
    byId('clear').hidden = start === undefined && end === undefined
    byId('in').setAttribute('aria-pressed', String(start !== undefined))
    byId('out').setAttribute('aria-pressed', String(end !== undefined))
    byId('loop').setAttribute('aria-pressed', String(loop))
    if (running) run()
    ui()
  }
  byId('in').onclick = () => range(ms, end)
  byId('out').onclick = () => range(ms <= (start ?? 0) ? undefined : start, ms)
  byId('clear').onclick = () => range(undefined, undefined, false)
  byId('loop').onclick = () => range(start, end, !loop)
  speed.onchange = () => {
    if (running) run()
  }
  play.onclick = () => (running ? pause() : run())
  byId('prev').onclick = () => step(-1)
  byId('next').onclick = () => step(1)
  clock.onfocus = () => {
    pause()
    clock.select()
  }
  clock.onkeydown = (e) => {
    if (e.key === 'Enter') clock.blur()
    if (e.key === 'Escape') {
      clock.value = stamp(ms)
      clock.blur()
    }
  }
  clock.onblur = () => {
    const t = parseTime(clock.value)
    if (Number.isFinite(t)) go(t)
    else clock.value = stamp(ms)
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
  })
  pause()
  return {
    get ms() {
      return ms
    },
    get playing() {
      return running
    },
    get range() {
      return { start, end, loop }
    },
    rangeTo: range,
    go,
    pause,
    run,
    step,
    seek,
    scroll(t: number) {
      pause()
      manual++
      ms = clamp(t, 0, stage.timeline.duration)
      ui()
    },
    shuttle(d: number) {
      const speed = running && Math.sign(rate) === d ? Math.abs(rate) : 0
      run(d * (speed < 1 ? 1 : speed < 2 ? 2 : 4))
    },
  }
}
export type Transport = ReturnType<typeof transport>
