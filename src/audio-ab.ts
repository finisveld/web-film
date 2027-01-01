// This function is inlined into the page; keep it independent of module scope.
async function player() {
  const video = document.querySelector('video')!
  const play = document.querySelector<HTMLButtonElement>('#play')!
  const seek = document.querySelector('input')!
  const clock = document.querySelector('#clock')!
  const choices = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wav]'))
  let selected = 0
  let source: AudioBufferSourceNode | undefined
  let origin = 0

  function silence() {
    source?.stop()
    source = undefined
  }

  function fail(message: string) {
    silence()
    video.pause()
    play.disabled = true
    play.textContent = 'Play'
    document.querySelector('[role=alert]')!.textContent = message
  }

  const videoError = () => fail('Unable to play the MP4 video. Check the file and H.264 support.')
  video.onerror = videoError
  if (video.error) return videoError()

  let audio: AudioContext
  let tracks: AudioBuffer[]
  try {
    audio = new AudioContext()
    tracks = await Promise.all(
      choices.map((button) => {
        const url = button.dataset.wav!
        const binary = atob(url.slice(url.indexOf(',') + 1))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
        return audio.decodeAudioData(bytes.buffer)
      })
    )
  } catch {
    return fail('Unable to load the WAV tracks. Check the files and Web Audio support.')
  }
  if (video.error) return

  // Video is the master clock. Keep the exact audio position across switches,
  // re-anchoring after interruptions, loop wraps or appreciable clock drift.
  function sync() {
    if (
      audio.state !== 'running' ||
      video.paused ||
      video.ended ||
      video.seeking ||
      video.readyState < video.HAVE_FUTURE_DATA
    )
      return silence()
    const now = audio.currentTime
    const position = video.currentTime
    const track = tracks[selected]!
    if (!source || Math.abs(now - origin - position) > 0.06) {
      origin = now - position
    } else if (source.buffer === track) {
      return
    }
    silence()
    source = audio.createBufferSource()
    source.buffer = track
    source.connect(audio.destination)
    source.start(now, now - origin)
  }

  function time(seconds: number) {
    const withinMinute = (Math.floor(seconds * 10) % 600) / 10
    return Math.floor(seconds / 60) + ':' + withinMinute.toFixed(1).padStart(4, '0')
  }

  function update() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0
    seek.disabled = !duration
    seek.max = String(duration)
    seek.value = String(video.currentTime)
    clock.textContent = time(video.currentTime) + ' / ' + time(duration)
    if (source) sync()
  }

  video.ondurationchange = video.ontimeupdate = update
  video.onwaiting = video.onseeking = silence
  audio.onstatechange = video.onplaying = video.onseeked = sync
  video.onplay = () => {
    play.textContent = 'Pause'
  }
  video.onpause = video.onended = () => {
    silence()
    play.textContent = 'Play'
    update()
  }
  seek.oninput = () => {
    silence()
    video.currentTime = seek.valueAsNumber
    update()
  }

  function toggle() {
    if (play.disabled) return
    if (!video.paused) {
      silence()
      video.pause()
      return
    }
    if (video.ended) video.currentTime = 0
    audio.resume().catch(() => fail('Unable to start audio playback.'))
    video.play().catch((error) => {
      if (error.name !== 'AbortError') videoError()
    })
  }

  function select(index: number) {
    selected = index
    choices.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)))
    if (source) sync()
  }

  choices.forEach((button, i) => {
    button.onclick = () => select(i)
  })
  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const key = event.key.toLowerCase()
    if (key !== ' ' && key !== 'a' && key !== 'b') return
    event.preventDefault()
    if (event.repeat) return
    if (key === ' ') toggle()
    else select(key === 'a' ? 0 : 1)
  })
  video.onclick = play.onclick = toggle
  play.textContent = 'Play'
  play.disabled = false
  update()
}

export function audioComparison(video: Buffer, a: Buffer, b: Buffer, title: string): string {
  const safe = title
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
  const choice = (key: string, name: string, data: Buffer) =>
    `<button aria-pressed="${key === 'A'}" aria-keyshortcuts="${key}" data-wav="data:audio/wav;base64,${data.toString('base64')}"><kbd>${key}</kbd> ${name}</button>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safe}</title>
<style>
* { box-sizing:border-box }
body { color-scheme:dark; margin:0; min-height:100svh; padding:clamp(12px,4vw,36px); display:grid; place-items:center; background:#0c0e12; color:#f4f6fa; font:16px system-ui,sans-serif }
main { width:min(100%,960px); min-width:0 }
small { color:#88e6cf; font-weight:650; text-transform:uppercase; letter-spacing:.14em }
h1 { font-size:clamp(20px,3vw,30px); margin:.2em 0 .7em; overflow-wrap:anywhere }
section { background:#191d24; border:1px solid #303640; border-radius:16px; overflow:hidden }
video { display:block; width:100%; aspect-ratio:auto 16/9; max-height:max(180px,100svh - 18rem); object-fit:contain; background:black; cursor:pointer }
.transport, .tracks { display:flex; align-items:center; gap:clamp(8px,2vw,16px) }
.transport { padding:clamp(8px,2vw,16px) }
button { padding:12px; border:1px solid #353c47; border-radius:10px; font:inherit; font-weight:600; color:inherit; background:#191d24; cursor:pointer }
button:hover { border-color:#88e6cf }
:focus-visible { outline:3px solid white; outline-offset:2px }
#play { min-width:5em; background:#88e6cf; color:#0c201b; border:0 }
input { flex:1; min-width:0; margin:0; height:32px; accent-color:#88e6cf; cursor:pointer }
#clock { font-size:14px; font-variant-numeric:tabular-nums; color:#ced4df; white-space:nowrap }
.tracks { margin-top:16px }
.tracks button { flex:1 }
kbd { display:inline-block; padding:3px 7px; margin-right:4px; background:#333b47; border-radius:5px }
[aria-pressed=true] { background:#162c2a; border-color:#88e6cf; color:#88e6cf }
[aria-pressed=true] kbd { background:#88e6cf; color:#0c201b }
[role=alert] { color:#ffada8 }
[role=alert]:empty { display:none }
</style>
</head>
<body>
<main>
  <small>Audio comparison</small>
  <h1>${safe}</h1>
  <section aria-label="Playback">
    <video muted loop playsinline preload="auto" src="data:video/mp4;base64,${video.toString('base64')}"></video>
    <div class="transport">
      <button id="play" aria-keyshortcuts="Space" title="Play or pause (Space)" disabled>Loading…</button>
      <input type="range" aria-label="Seek (seconds)" min="0" step="0.1" value="0" disabled>
      <span id="clock">0:00.0 / 0:00.0</span>
    </div>
  </section>
  <div class="tracks" role="group" aria-label="Audio track">
    ${choice('A', 'Original', a)}
    ${choice('B', 'Edit', b)}
  </div>
  <p role="alert"></p>
</main>
<script>(${player.toString()})();</script>
</body>
</html>`
}
