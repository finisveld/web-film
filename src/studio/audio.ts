import type { StudioProject } from '../studio.js'
import { byId } from './dom.js'
import { request } from './bridge.js'

export function mixer(p: StudioProject, redraw: () => void, notice: (s: string) => void) {
  const mute = byId<HTMLButtonElement>('mute'),
    volume = byId<HTMLInputElement>('volume')
  const tracks = p.audio.map(({ url, label, peaks }) => {
    const media = new Audio()
    media.preload = 'metadata'
    media.src = url
    const track = { media, label, points: [] as number[], muted: false }
    request<number[]>(peaks)
      .then((wave) => {
        track.points = wave
        redraw()
      })
      .catch(() => notice('Waveform unavailable for ' + label))
    return track
  })
  let silenced = false,
    linked = true
  const gain = () => {
    for (const t of tracks) {
      t.media.volume = +volume.value
      t.media.muted = silenced || t.muted || !linked
    }
    mute.classList.toggle('alternate', silenced || !+volume.value || !linked)
    mute.setAttribute('aria-pressed', String(silenced))
    mute.title = linked ? 'Toggle audio' : 'Mix suspended while timing differs'
  }
  volume.oninput = () => {
    silenced = false
    gain()
  }
  mute.onclick = () => {
    silenced = !silenced
    gain()
  }
  volume.hidden = mute.hidden = !tracks.length
  function pause() {
    for (const t of tracks) t.media.pause()
  }
  function play(ms: number, rate: number) {
    pause()
    if (!linked || rate < 0) return
    for (const { media } of tracks) {
      if (media.error || ms >= media.duration * 1000) continue
      media.currentTime = ms / 1000
      media.playbackRate = rate
      media.play().catch((e) => {
        if (e.name !== 'AbortError') notice('Audio unavailable. ' + e.message)
      })
    }
  }
  return {
    tracks,
    pause,
    play,
    gain,
    link(on: boolean) {
      linked = on
      if (!on) pause()
      volume.disabled = mute.disabled = !on
      gain()
    },
    time() {
      const leader = tracks[0]?.media
      if (!linked || !leader || leader.paused || leader.ended || leader.error) return
      for (const { media } of tracks.slice(1)) {
        if (!media.paused && Math.abs(media.currentTime - leader.currentTime) > 0.045)
          media.currentTime = leader.currentTime
      }
      return leader.currentTime * 1000
    },
  }
}
export type Mixer = ReturnType<typeof mixer>
