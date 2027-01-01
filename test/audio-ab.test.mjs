import assert from 'node:assert/strict'
import test from 'node:test'
import { Script } from 'node:vm'

// In a source-only checkout, Node can strip the types without a build step.
const { audioComparison } = await import('../dist/audio-ab.js').catch((error) => {
  if (
    error.code !== 'ERR_MODULE_NOT_FOUND' ||
    error.url !== new URL('../dist/audio-ab.js', import.meta.url).href
  )
    throw error
  return import('../src/audio-ab.ts')
})

const video = Buffer.from([0, 1, 2, 255])
const a = Buffer.from([251, 255, 254])
const b = Buffer.from([0, 0, 127, 128, 255])
const title = `A & B </title><script>alert("x")</script> 'test'`
const html = audioComparison(video, a, b, title)

test('escapes the title in the document title and heading', () => {
  const safe = 'A &amp; B &lt;/title&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &#39;test&#39;'
  assert.ok(html.includes(`<title>${safe}</title>`))
  assert.ok(html.includes(`<h1>${safe}</h1>`))
  assert.ok(!html.includes(title))
})

test('embeds one looping video and the two WAVs in A/B order, offline', () => {
  assert.equal(html.match(/<video\b/g)?.length, 1)
  assert.match(html, /<video\b[^>]*\bloop\b/)
  const media = [...html.matchAll(/data:([^;]+);base64,([a-zA-Z0-9+/=]+)/g)]
  assert.deepEqual(
    media.map(([, type, data]) => [type, Buffer.from(data, 'base64')]),
    [
      ['video/mp4', video],
      ['audio/wav', a],
      ['audio/wav', b],
    ]
  )
  assert.doesNotMatch(html, /https?:\/\/|\bfetch\s*\(/i)
})

const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]

test('the embedded player is a single valid classic script', () => {
  assert.equal(scripts.length, 1)
  assert.ok(scripts[0][1].trim())
  new Script(scripts[0][1])
})

async function setupPlayer() {
  const video = {
    paused: true,
    currentTime: 0,
    duration: 5,
    readyState: 4,
    HAVE_FUTURE_DATA: 3,
    async play() {
      this.paused = false
      this.onplaying()
    },
    pause() {
      this.paused = true
      this.onpause()
    },
  }
  const input = {}
  const elements = { video, input, '#play': {}, '#clock': {} }
  const choices = [...html.matchAll(/data-wav="([^"]+)"/g)].map(([, wav]) => ({
    dataset: { wav },
    setAttribute() {},
  }))
  const document = {
    querySelector: (selector) => elements[selector],
    querySelectorAll: () => choices,
    addEventListener(name, listener) {
      this[name] = listener
    },
  }
  let now = 10
  let active
  class AudioContext {
    state = 'running'
    get currentTime() {
      return now
    }
    async resume() {}
    async decodeAudioData(bytes) {
      return Buffer.from(bytes)
    }
    createBufferSource() {
      return {
        connect() {},
        start(_, offset) {
          assert.equal(active, undefined, 'tracks must never overlap')
          active = [this.buffer, offset]
        },
        stop() {
          active = undefined
        },
      }
    }
  }
  await new Script(scripts[0][1]).runInNewContext({ document, AudioContext, atob })
  const press = (key, options) => document.keydown({ key, preventDefault() {}, ...options })
  function tick(time, position) {
    now = time
    video.currentTime = position
    video.ontimeupdate()
  }
  return { press, video, input, tick, current: () => active }
}

test('switches in place and silences audio during seeks and pauses', async () => {
  const { press, video, input, tick, current } = await setupPlayer()
  press(' ')
  assert.deepEqual(current(), [a, 0])
  tick(11.5, 1.5)
  press('b')
  assert.deepEqual(current(), [b, 1.5])
  input.valueAsNumber = 4
  input.oninput()
  assert.equal(current(), undefined)
  video.onseeked()
  assert.deepEqual(current(), [b, 4])
  press(' ')
  press('A')
  assert.equal(current(), undefined)
  press(' ')
  assert.deepEqual(current(), [a, 4])
  tick(12.5, 0)
  assert.deepEqual(current(), [a, 0])
})

test('switching while buffering follows the picture clock and tolerates small drift', async () => {
  const { press, video, tick, current } = await setupPlayer()
  press(' ')
  video.readyState = 2
  video.onwaiting()
  press('b')
  press('a', { ctrlKey: true })
  press(' ', { repeat: true })
  tick(13.25, 1.25)
  assert.equal(current(), undefined)

  video.readyState = 4
  video.onplaying()
  const resumed = current()
  assert.deepEqual(resumed, [b, 1.25])
  tick(13.8, 1.75) // A 50 ms difference should not restart the sound.
  assert.equal(current(), resumed)
  tick(14.125, 2)
  assert.deepEqual(current(), [b, 2])
  tick(14.5, 2.5)
  assert.deepEqual(current(), [b, 2.5])
})
