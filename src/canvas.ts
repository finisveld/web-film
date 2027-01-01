import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPlayer, type PlacedShot } from './runtime.js'
import type { Film, Block } from './plan.js'
import type { Settings } from './profile.js'

export type CanvasSurface = { data(): Uint8Array; dispose?(): void | Promise<void> }
export type SurfaceFactory = (options: {
  width: number
  height: number
  fps: number
}) => CanvasSurface | Promise<CanvasSurface>

export async function surface(film: Film, dir: string) {
  const load = (name: string) => import(pathToFileURL(resolve(dir, name)).href)
  const { createSurface } = await load(film.entry)
  if (typeof createSurface !== 'function') throw Error('Canvas entry must export createSurface')
  const { width, height, fps, frameCount } = film
  const canvas: CanvasSurface = await createSurface({ width, height, fps })
  const player = createPlayer(
    { fps, frameCount, shots: film.shots as PlacedShot[] },
    { canvas, width, height },
    (shot) => load(shot.source.entry)
  )
  return { canvas, player }
}

export function canvasCapture(film: Film, dir: string, settings: Settings) {
  let active: Awaited<ReturnType<typeof surface>> | undefined
  const { encoder } = settings
  return {
    async capture(blocks: Block[], file: string, _revision: string, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const start = performance.now()
      active ??= await surface(film, dir)
      const { canvas, player } = active
      const setupMs = Math.round(performance.now() - start)
      const gop = String(blocks[0]!.end - blocks[0]!.start)
      const level = { quality: 'p5', balanced: 'p4', fast: 'p2' }[settings.preset]
      const cpu = { quality: 'veryfast', balanced: 'superfast', fast: 'ultrafast' }[settings.preset]
      const qp = String(Math.max(settings.qp, 1))
      const codec =
        encoder === 'nvenc'
          ? [
              'h264_nvenc',
              '-preset',
              level,
              '-tune',
              'hq',
              '-rc',
              'constqp',
              '-qp',
              qp,
              '-forced-idr',
              '1',
              '-no-scenecut',
              '1',
              '-rc-lookahead',
              '0',
            ]
          : [
              'libx264',
              '-preset',
              cpu,
              '-qp',
              qp,
              '-threads',
              '8',
              '-sc_threshold',
              '0',
              '-x264-params',
              'open-gop=0:mbtree=0',
            ]
      const child = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-nostdin',
          '-v',
          'error',
          '-n',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgba',
          '-s',
          film.width + 'x' + film.height,
          '-framerate',
          String(film.fps),
          '-i',
          'pipe:0',
          '-an',
          '-vf',
          'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
          '-colorspace',
          'bt709',
          '-color_primaries',
          'bt709',
          '-color_trc',
          'bt709',
          '-color_range',
          'tv',
          '-c:v',
          ...codec,
          '-bf',
          '0',
          '-g',
          gop,
          '-keyint_min',
          gop,
          '-movflags',
          '+faststart',
          file,
        ],
        { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, signal }
      )
      let detail = '',
        error: Error | undefined
      child.stderr.on('data', (b) => (detail = (detail + b.toString()).slice(-2000)))
      child.stdin.on('error', (e) => (error = e))
      child.on('error', (e) => (error = e))
      const done = new Promise<number | null>((resolve) => child.once('close', resolve))
      let frames = 0,
        paint = 0,
        pipe = 0
      try {
        for (const block of blocks)
          for (let f = block.start; f < block.end; f++) {
            signal?.throwIfAborted()
            if (error) throw error
            const first = performance.now()
            await player.seekFrame(f)
            const pixels = canvas.data()
            if (pixels.byteLength !== film.width * film.height * 4)
              throw Error('Expected a packed RGBA surface')
            const wrote = performance.now()
            // The bytes may point at a live Canvas buffer. Do not repaint until the pipe releases it.
            await new Promise<void>((ok, fail) => child.stdin.write(pixels, (e) => (e ? fail(e) : ok())))
            paint += wrote - first
            pipe += performance.now() - wrote
            frames++
          }
        child.stdin.end()
        const code = await done
        signal?.throwIfAborted()
        if (code !== 0 || error) throw error ?? Error('FFmpeg exited with ' + code)
        return {
          frames,
          encoder,
          workers: 1,
          ms: Math.round(performance.now() - start) - setupMs,
          setupMs,
          paintMs: Math.round(paint),
          pipeMs: Math.round(pipe),
        }
      } catch (e) {
        if (child.exitCode === null) child.kill()
        await done
        signal?.throwIfAborted()
        if (detail) throw Error('Canvas encoding failed. ' + detail.trim(), { cause: e })
        throw e
      }
    },
    async close() {
      try {
        await active?.player.close()
      } finally {
        await active?.canvas.dispose?.()
      }
    },
  }
}
