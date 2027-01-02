import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream, statSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { extname } from 'node:path'
import { pipeline } from 'node:stream/promises'

const mime: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
}

/** Browsers seek into long private mixes with single byte-range requests. */
export async function streamAudio(
  path: string,
  range: string | undefined,
  res: ServerResponse,
  head: boolean
) {
  const { size } = statSync(path)
  let start = 0,
    end = size - 1
  res.setHeader('Accept-Ranges', 'bytes')
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/i.exec(range)
    if (parts?.[1]) {
      start = Number(parts[1])
      if (parts[2]) end = Math.min(end, Number(parts[2]))
    } else if (parts?.[2]) start = Math.max(0, size - Number(parts[2]))
    else start = size
    if (start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end()
      return
    }
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
  }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': mime[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': end - start + 1,
  })
  if (head || !size) res.end()
  else await pipeline(createReadStream(path, { start, end }), res)
}

// Decimate in FFmpeg, then reduce both channels to 20 ms buckets without
// buffering the recording. A mono downmix would hide out-of-phase peaks.
async function peaks(path: string, signal: AbortSignal) {
  const child = spawn(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      path,
      '-map',
      '0:a:0',
      '-ac',
      '2',
      '-ar',
      '16000',
      '-f',
      's16le',
      'pipe:1',
    ],
    { signal, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  )
  const output: number[] = []
  let count = 0,
    peak = 0,
    tail: number | undefined
  const flush = () => {
    output.push(Math.round((peak / 32768) * 10000) / 10000)
    peak = count = 0
  }
  child.stdout.on('data', (bytes: Buffer) => {
    if (tail !== undefined) bytes = Buffer.concat([Buffer.from([tail]), bytes])
    const end = bytes.length - (bytes.length % 2)
    tail = bytes[end]
    for (let i = 0; i < end; i += 2) {
      peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)))
      if (++count === 640) flush()
    }
  })
  const [code] = await once(child, 'close')
  if (code !== 0) throw Error('Cannot read waveform. Check the audio and FFmpeg installation.')
  if (count) flush()
  return output
}

export function waveforms() {
  const controller = new AbortController()
  const cache = new Map<string, { key: string; data: Promise<number[]> }>()
  return {
    read(path: string) {
      const stat = statSync(path)
      const key = stat.size + '/' + stat.mtimeMs
      const hit = cache.get(path)
      if (hit?.key === key) return hit.data
      const data = peaks(path, controller.signal)
      cache.set(path, { key, data })
      data.catch(() => {
        if (cache.get(path)?.data === data) cache.delete(path)
      })
      return data
    },
    close() {
      controller.abort()
      cache.clear()
    },
  }
}
