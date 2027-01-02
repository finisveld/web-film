import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { waveFile } from '../dist/audio-pcm.js'
import { serveStudio, compileProject, clip } from '../dist/index.js'

const config = { name: 'Work', width: 800, height: 450, fps: 30, url: 'http://127.0.0.1:4321/rehearsal' }
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'web-film-studio-'))
  let server
  t.after(async () => {
    await server?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    async host(project, overrides = {}) {
      server = await serveStudio(project, { dir, cache: join(dir, '.cache'), encoder: 'x264', ...overrides })
      const { url } = server
      const get = (route, options) => fetch(new URL(route, url), options)
      const projectData = async () => (await get('project')).json()
      const p = await projectData()
      const resource = (name, options) => get(p.token + '/' + name, options)
      const post = (name, body, origin = new URL(url).origin) =>
        resource(name, {
          method: 'POST',
          headers: { origin, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      return { p, url, get, projectData, resource, post, close: server.close }
    },
  }
}

test('live page uses a changing project revision and gates saves on origin, route and revision', async (t) => {
  const { host } = setup(t)
  let revision = 'first',
    saves = 0,
    closed = 0
  const edits = { intro: { hold: 2300, travel: 300 } }
  const { p, post, get, resource, close, projectData } = await host({
    ...config,
    sources: ['src/scene.mjs'],
    getRevision: () => revision,
    close: async () => {
      closed++
    },
    getAudio: () => (saves ? [] : [{ file: 'private.wav', label: 'Mix' }]),
    async save(data, before) {
      assert.equal(before, 'first')
      assert.deepEqual(data, edits)
      saves++
      return (revision = 'second')
    },
  })
  assert.equal(p.liveUrl, config.url)
  assert.equal(p.revision, revision)
  assert.equal(p.editable, true)
  assert.equal(p.audio.length, 1)
  assert.equal(JSON.stringify(p).includes('private.wav'), false)
  assert.equal((await get('project', { headers: { Origin: 'https://example.org' } })).status, 404)
  assert.equal((await get('/project')).status, 404)
  const change = { edits, revision }
  assert.equal((await post('save', change, 'http://127.0.0.1:1')).status, 404)
  assert.equal((await resource('save', { method: 'POST', body: JSON.stringify(change) })).status, 404)
  assert.equal((await post('open', { source: '../unknown' })).status, 400)
  assert.equal((await post('save', { revision })).status, 400)
  assert.equal((await post('save', { revision, edits: { data: 'x'.repeat(1048576) } })).status, 400)
  assert.equal((await post('save', change)).status, 423)
  assert.equal((await post('unlock', { revision: 'stale' })).status, 409)
  const unlock = async () => (await post('unlock', { revision })).json()
  const tab = await unlock()
  const other = await unlock()
  assert.notEqual(tab.editSession, other.editSession)
  assert.equal((await post('lock', tab)).status, 200)
  assert.equal((await post('save', { ...change, ...tab })).status, 423)
  assert.equal((await post('save', change)).status, 423)
  assert.equal(saves, 0)
  const second = await unlock()
  const responses = await Promise.all(
    [other, second].map((session) => post('save', { ...change, ...session }))
  )
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409])
  assert.deepEqual(await responses.find((r) => r.ok).json(), { revision: 'second' })
  assert.equal(saves, 1)
  const used = responses[0].ok ? other : second
  assert.equal((await post('save', { edits, revision, ...used })).status, 423)
  assert.deepEqual((await projectData()).audio, [])
  await Promise.all([close(), close()])
  assert.equal(closed, 1)
})

test('Studio releases a project when setup fails', async () => {
  let closed = 0
  for (const app of [
    { ...config, url: 'https://example.org' },
    { ...config, entry: 'scene.js' },
    { ...config, url: undefined },
    { ...config, width: -1 },
  ])
    await assert.rejects(
      serveStudio({
        ...app,
        close: async () => {
          closed++
        },
      })
    )
  assert.equal(closed, 4)
})

test('bundled previews reload imported browser code without a server render', async (t) => {
  const { dir, host } = setup(t)
  writeFileSync(
    join(dir, 'entry.mjs'),
    "import {scene} from './scene.mjs';import './style.css';window.filmStudio=scene"
  )
  writeFileSync(join(dir, 'style.css'), 'body{margin:12px}')
  writeFileSync(join(dir, 'scene.mjs'), "export const scene={name:'first-shot'}")
  const { p, resource, post } = await host({ ...config, url: undefined, entry: 'entry.mjs' })
  assert.equal(p.live, true)
  assert.equal(p.native, false)
  assert.equal((await post('unlock', { revision: p.revision })).status, 404)
  assert.equal((await resource('frame/0')).status, 404)
  assert.match(await (await resource('stage')).text(), /live\.js/)
  assert.match(await (await resource('live.js')).text(), /first-shot/)
  assert.match(await (await resource('live.css')).text(), /12px/)
  const monitor = await resource('events', { signal: AbortSignal.timeout(10000) })
  const reader = monitor.body.getReader()
  const next = async () => new TextDecoder().decode((await reader.read()).value)
  assert.match(await next(), /watching/)
  writeFileSync(join(dir, 'scene.mjs'), "export const scene={name:'second-shot'}")
  assert.match(await next(), /data: reload/)
  await reader.cancel()
  assert.match(await (await resource('live.js')).text(), /second-shot/)
})

test('audio supports seeking, private path isolation and 20 ms peaks including the final partial bucket', async (t) => {
  const { dir, host } = setup(t)
  const pcm = Buffer.alloc(4 * 48 * 55)
  for (let i = 0; i < pcm.length; i += 4) {
    pcm.writeInt16LE(8192, i)
    pcm.writeInt16LE(-8192, i + 2)
  }
  const wav = waveFile(pcm)
  writeFileSync(join(dir, 'sound.wav'), wav)
  const { get, p, resource } = await host({ ...config, audio: [{ file: 'sound.wav', label: 'Sound' }] })
  const { url, peaks } = p.audio[0]
  const head = await get(url, { method: 'HEAD' })
  assert.equal(head.headers.get('Content-Length'), String(wav.length))
  assert.equal(head.headers.get('Accept-Ranges'), 'bytes')
  assert.equal(head.headers.get('Content-Type'), 'audio/wav')
  for (const [range, a, b] of [
    ['2-8', 2, 8],
    ['-10', wav.length - 10, wav.length - 1],
    ['128-', 128, wav.length - 1],
  ]) {
    const r = await get(url, { headers: { Range: 'bytes=' + range } })
    assert.equal(r.status, 206)
    assert.equal(r.headers.get('Content-Range'), 'bytes ' + a + '-' + b + '/' + wav.length)
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), wav.subarray(a, b + 1))
  }
  for (const range of ['1-0', '99999-', '-0', '1-2,4-5', '-', 'bad'])
    assert.equal((await get(url, { headers: { Range: 'bytes=' + range } })).status, 416)
  assert.equal((await resource('audio/1')).status, 404)
  assert.equal((await resource('sound.wav')).status, 404)
  const result = await (await get(peaks)).json()
  assert.equal(result.length, 3)
  assert.ok(result.every((peak) => peak > 0.24 && peak < 0.26))
})

test('capture-only projects still load the original browser stage', async (t) => {
  const { dir, host } = setup(t)
  writeFileSync(join(dir, 'image.html'), '<script>window.seek=()=>{}</script>')
  const { p, resource, post } = await host(
    {
      entry: 'image.html',
      inputs: [],
      width: 640,
      height: 360,
      fps: 30,
      frameCount: 30,
    },
    { render: async (from, to) => from + '-' + to + '.mp4' }
  )
  assert.equal(p.live, false)
  assert.equal(p.frameCount, 30)
  assert.match(await (await resource('stage')).text(), /image\.html/)
  assert.equal((await resource('events')).status, 404)
  assert.equal((await post('render', { from: 5, to: 31, revision: p.revision })).status, 400)
  assert.deepEqual(await (await post('render', { from: 5, to: 30, revision: p.revision })).json(), {
    output: '5-30.mp4',
  })
})

test('Studio validates ranges, serializes edits against reviews and aborts active work on close', async (t) => {
  const { host } = setup(t)
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const { p, post, close } = await host({
    ...config,
    revision: 'v1',
    save: async () => 'v2',
    render: async (from, to, signal) => {
      started.resolve([from, to])
      await once(signal, 'abort')
      stopped.resolve()
      signal.throwIfAborted()
    },
  })
  assert.equal(p.canRender, true)
  for (const range of [{}, { from: -1, to: 1 }, { from: 2, to: 2 }, { from: 0, to: 1.1 }])
    assert.equal((await post('render', range)).status, 400)
  const range = { from: 2, to: 5 }
  assert.equal((await post('render', { ...range, revision: 'stale' })).status, 409)
  const pending = post('render', range).catch(() => {})
  assert.deepEqual(await started.promise, [2, 5])
  assert.equal((await post('render', range)).status, 409)
  const session = await (await post('unlock', { revision: 'v1' })).json()
  assert.equal((await post('save', { revision: 'v1', edits: {}, ...session })).status, 409)
  await Promise.all([close(), pending, stopped.promise])
})

test('dev launches live, then only an explicit review prepares and samples the selected range', async (t) => {
  const { dir } = setup(t)
  writeFileSync(
    join(dir, 'canvas.mjs'),
    'export function createSurface(){const bytes=new Uint8Array(160*90*4);return {data:()=>bytes}}'
  )
  writeFileSync(
    join(dir, 'shot.mjs'),
    'export function draw({canvas,localFrame}){canvas.data().fill(localFrame)}'
  )
  const picture = compileProject(
    {
      backend: 'canvas',
      entry: 'canvas.mjs',
      inputs: ['canvas.mjs'],
      clips: [clip({ id: 'opening', entry: 'shot.mjs', duration: 1 })],
      width: 160,
      height: 90,
      fps: 30,
    },
    dir
  )
  writeFileSync(
    join(dir, 'web-film.config.mjs'),
    `import {existsSync,writeFileSync} from 'node:fs'
    export default ({quality,variant})=>{
      if(!existsSync('prepared')||quality!=='preview'||variant!=='draft')throw Error('Missing preparation')
      return ${JSON.stringify(picture)}
    }
    export function studio({dir,variant}){
      if(dir!==process.cwd())throw Error('Wrong root')
      return {...${JSON.stringify(config)},name:variant,beforeRender:async()=>writeFileSync('prepared','ok')}
    }`
  )
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
      'dev',
      'opening',
      '--from',
      '6',
      '--variant',
      'draft',
      '--json',
    ],
    { cwd: dir, windowsHide: true }
  )
  const lines = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      once(child, 'exit').then(([code]) => {
        throw Error('CLI exited with ' + code)
      }),
    ])
    const { url, start } = JSON.parse(line)
    assert.equal(start, 6)
    assert.equal(new URL(url).searchParams.get('shot'), 'opening')
    assert.equal(new URL(url).searchParams.get('frame'), '6')
    const p = await (await fetch(new URL('project', url))).json()
    assert.equal(p.name, 'draft')
    assert.equal(p.live, true)
    assert.equal(p.canRender, true)
    const review = await fetch(new URL(p.token + '/render', url), {
      method: 'POST',
      headers: { origin: new URL(url).origin, 'content-type': 'application/json' },
      body: JSON.stringify({ from: 6, to: 9, output: 'somewhere-else.mp4' }),
      signal: AbortSignal.timeout(30000),
    })
    const result = await review.text()
    assert.equal(review.status, 200, result)
    const { output } = JSON.parse(result)
    assert.equal(dirname(output), join(dir, '.web-film', 'reviews'))
    const frames = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', output],
      { encoding: 'utf8', windowsHide: true }
    )
    assert.equal(frames.trim(), '3')
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  }
})
