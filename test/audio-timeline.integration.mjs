import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import {
  compileProject,
  clip,
  master,
  premix,
  mixAudio,
  inspectAudio,
  diffAudio,
  proofAudio,
  duck,
  sound,
} from '../dist/index.js'
import { waveFile } from '../dist/audio-pcm.js'

const encoder = process.env.WEB_FILM_TEST_ENCODER || 'x264'
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'audio-film-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const save = (path, data) => writeFileSync(join(dir, path), data)
  save(
    'surface.mjs',
    'export function createSurface({width,height}){const a=new Uint8Array(width*height*4); return {data:()=>a}}'
  )
  save('draw.mjs', 'export function draw({canvas,localFrame}){canvas.data().fill(localFrame*4)}')
  const film = compileProject(
    {
      name: 'Listen',
      width: 160,
      height: 90,
      fps: 20,
      entry: 'surface.mjs',
      backend: 'canvas',
      inputs: ['surface.mjs'],
      clips: [clip({ id: 'scene', entry: 'draw.mjs', duration: 3 })],
    },
    dir
  )
  const options = { dir, encoder, cache: join(dir, 'cache') }
  const constant = (n) => waveFile(Buffer.from(new Int16Array(3 * 96000).fill(n).buffer))
  save('bed.wav', constant(2000))
  save('click.wav', constant(4000))
  const timeline = {
    buses: [{ id: 'music', level: duck({ at: 1.2, duration: 0.1, gain: -6 }) }, { id: 'sfx' }],
    cues: [
      sound({ id: 'bed', bus: 'music', source: 'bed.wav', at: 0, duration: 3 }),
      sound({
        id: 'first',
        bus: 'sfx',
        group: 'hits',
        source: 'click.wav',
        at: 0.25,
        duration: 0.5,
        fadeIn: 0.1,
      }),
      sound({
        id: 'second',
        bus: 'sfx',
        group: 'hits',
        source: 'click.wav',
        at: 1.1,
        duration: 0.5,
        takes: { soft: 'bed.wav' },
      }),
    ],
  }
  film.finish = { timeline }
  return { dir, options, film, timeline, save, constant }
}
test('an independent occurrence changes one block, preserves picture, and admits a reversible alternative', async (t) => {
  const { film, options, dir, timeline, save, constant } = fixture(t)
  const output = join(dir, 'mix.wav')
  const mix = (args = {}) => mixAudio(film, { output, ...args }, options)
  const first = mix()
  assert.equal(first.mixedBlocks, 3)
  const original = readFileSync(output)
  assert.equal(original.readInt16LE(44 + 48000 * 4 * 0.5), 6000)
  assert.equal(mix().cachedBlocks, 3)
  const mute = mix({ mute: ['second'] })
  assert.equal(mute.mixedBlocks, 1)
  assert.equal(mute.cachedBlocks, 2)
  const muted = readFileSync(output)
  assert.deepEqual(muted.subarray(0, 44 + 192000), original.subarray(0, 44 + 192000))
  assert.ok(Math.abs(muted.readInt16LE(44 + 192000 * 1.25) - 1002) < 2)
  assert.deepEqual(diffAudio(first.snapshot, mute.snapshot).changed, ['second'])
  mix({ from: 8, to: 39 })
  assert.deepEqual(readFileSync(output).subarray(44), original.subarray(44 + 8 * 9600, 44 + 39 * 9600))
  assert.equal(mix({ takes: { second: 'soft' } }).mixedBlocks, 1)
  mix({ solo: ['hits'] })
  assert.equal(readFileSync(output).readInt16LE(44 + 192000 * 2), 0)
  assert.throws(() => mix({ output: join(dir, 'click.wav') }), /replace/)
  const movie = join(dir, 'film.mp4')
  const publish = () => master(film, { output: movie }, options)
  const before = await publish()
  assert.equal(before.encodedFrames, 60)
  assert.equal((await publish()).masterHit, true)
  save('click.wav', constant(5000))
  const after = await publish()
  assert.equal(after.encodedFrames, 0)
  assert.equal(after.audioMix.mixedBlocks, 2)
  assert.equal(after.audioMix.cachedBlocks, 1)
  const ok = readFileSync(movie)
  timeline.cues[0].trim = 1
  await assert.rejects(publish(), /bounds/)
  assert.deepEqual(readFileSync(movie), ok)
})
test('comparison and muxed proof use the same bounded picture clock', async (t) => {
  const { film, options, dir } = fixture(t)
  const job = { target: 'first', handles: 2, mute: ['first'], output: join(dir, 'proof.mp4') }
  const result = await proofAudio(film, job, options)
  assert.deepEqual([result.from, result.to], [3, 17])
  const comparison = await proofAudio(film, { ...job, compare: true, output: join(dir, 'ab.html') }, options)
  assert.deepEqual(comparison.diff.changed, ['first'])
  assert.match(readFileSync(comparison.output, 'utf8'), /data:video\/mp4/)
  const original = readFileSync(job.output)
  await assert.rejects(proofAudio(film, { ...job, mute: ['missing'] }, options))
  assert.deepEqual(readFileSync(job.output), original)
})
test('premix passes unchanged and CLI commands never write to a source', async (t) => {
  const { film, options, dir, save } = fixture(t)
  const output = join(dir, 'existing.wav')
  film.finish = { timeline: premix('bed.wav', 3) }
  mixAudio(film, { output }, options)
  assert.deepEqual(readFileSync(output), readFileSync(join(dir, 'bed.wav')))
  mixAudio(film, { output, mute: ['master'], from: 3, to: 14 }, options)
  assert.deepEqual(
    execFileSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 's16le', '-'], { windowsHide: true }),
    Buffer.alloc(11 * 9600)
  )
  const multi = fixture(t)
  const config = join(dir, 'clip.json')
  save('clip.json', JSON.stringify(multi.film))
  const run = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, ['dist/cli.js', 'audio', ...args, '-c', config, '--json'], {
        encoding: 'utf8',
        windowsHide: true,
      })
    )
  const file = join(dir, 'snapshot.json')
  assert.equal(run('list', '-o', file).cues.length, 3)
  assert.ok(existsSync(file))
  assert.equal(run('inspect', 'hits').cues.length, 2)
  assert.deepEqual(run('diff', '--against', file, '--take', 'second=soft').changed, ['second'])
  for (const op of ['mute', 'solo']) assert.equal(run(op, 'hits', '-o', output).samples, 144000)
  assert.equal(inspectAudio(film, {}, options).cues.length, 1)
})
