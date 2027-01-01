import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { storage } from './store.js'
import { integer, validate, type Film } from './plan.js'
export interface Options {
  dir?: string
  cache?: string
  workers?: number
  segmentSeconds?: number
  /** Upper bound on the number of blocks lost on interruption. */
  batchSize?: number
  /** Reload the full page for each batch when diagnosing stateful adapters. */
  reloadPage?: boolean
  encoder?: 'auto' | 'nvenc' | 'x264'
  preset?: 'quality' | 'balanced' | 'fast'
  qp?: number
  quality?: 'master' | 'preview'
  /** Additional partition for external font, rasterizer or driver settings. */
  profile?: string
}
const detected = new Map<string, 'nvenc' | 'x264'>()
function encoderFor(film: Film, choice: Options['encoder'] = 'auto') {
  if (choice !== 'auto') return choice
  const geometry = film.width + 'x' + film.height
  if (!detected.has(geometry)) {
    try {
      execFileSync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=black:s=' + geometry + ':d=0.08',
          '-frames:v',
          '1',
          '-c:v',
          'h264_nvenc',
          '-preset',
          'p5',
          '-f',
          'null',
          '-',
        ],
        { windowsHide: true, stdio: 'ignore', timeout: 15000 }
      )
      detected.set(geometry, 'nvenc')
    } catch {
      detected.set(geometry, 'x264')
    }
  }
  return detected.get(geometry)!
}
export function resolveProfile(film: Film, options: Options = {}) {
  validate(film)
  const dir = resolve(options.dir ?? '.')
  const cache = storage(options.cache ? resolve(dir, options.cache) : undefined)
  const seconds = integer(options.segmentSeconds ?? 2, 'segment seconds', 1, 60)
  const batchSize = integer(options.batchSize ?? (film.backend === 'canvas' ? 64 : 32), 'batch size', 1, 256)
  const quality = options.quality ?? 'master'
  const settings = {
    width: film.width,
    height: film.height,
    fps: film.fps,
    workers:
      film.backend === 'canvas'
        ? integer(options.workers ?? film.encoding?.workers ?? 1, 'workers', 1, 8)
        : integer(options.workers ?? film.encoding?.workers ?? 2, 'workers', 1, 32),
    encoder: encoderFor(film, options.encoder),
    preset: options.preset ?? (quality === 'preview' ? 'balanced' : 'quality'),
    qp: integer(options.qp ?? film.encoding?.qp ?? 11, 'QP', 0, 51),
    seek: 'custom' as const,
    loadTimeout: 120_000,
  }
  if (
    !['master', 'preview'].includes(quality) ||
    !['quality', 'balanced', 'fast'].includes(settings.preset) ||
    !['nvenc', 'x264'].includes(settings.encoder)
  )
    throw Error('Invalid rendering profile')
  if (film.previewOnly && quality !== 'preview')
    throw Error(
      'This edition has preview-only sources. Supply production assets or choose --quality preview.'
    )
  // Native scheduling changes throughput only. All workers use the same isolated scene clock.
  const profile = {
    settings: film.backend === 'canvas' ? { ...settings, workers: 1 } : settings,
    seconds,
    quality,
    profile: options.profile,
  }
  return { dir, cache, seconds, batchSize, settings, profile }
}
export type Settings = ReturnType<typeof resolveProfile>['settings']
