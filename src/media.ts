import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readSync, statSync, writeSync, rmSync, writeFileSync } from 'node:fs'
import type { Block, Film } from './plan.js'

interface Segment {
  sps: Buffer
  pps: Buffer
  mdatBytes: number
  sampleSizes: number[]
  syncSamples: number[]
  displayOrder?: number[]
}
export interface Piece {
  file: string
  checksum?: string
  offset: number
  meta: Segment
}

/** A valid video can still be unsuitable for lossless segment reuse. */
export class Incompatible extends Error {}

interface Packet {
  pts: number
  dts: number
  duration: number
  size: string
  pos: string
  flags: string
}

export function codecConfig(dump: string) {
  const hex = dump
    .split('\n')
    .map((line) => line.split(': ')[1]?.split('  ')[0]?.replaceAll(' ', '') ?? '')
    .join('')
  const b = Buffer.from(hex, 'hex')
  if (b.length < 12 || b[0] !== 1 || (b[4]! & 3) !== 3 || (b[5]! & 31) !== 1)
    throw new Incompatible('Expected AVC with four-byte NAL lengths and one SPS')
  const end = 8 + b.readUInt16BE(6)
  if (end + 3 >= b.length || b[end] !== 1) throw new Incompatible('Expected one PPS')
  const stop = end + 3 + b.readUInt16BE(end + 1)
  if (stop === end + 3 || stop > b.length || (b[8]! & 31) !== 7 || (b[end + 3]! & 31) !== 8)
    throw new Incompatible('Invalid AVC parameter sets')
  return { sps: b.subarray(8, end), pps: b.subarray(end + 3, stop) }
}

function read(file: string, offset: number, size: number) {
  const fd = openSync(file, 'r')
  try {
    const data = Buffer.allocUnsafe(size)
    let i = 0
    while (i < size) {
      const n = readSync(fd, data, i, size - i, offset + i)
      if (!n) throw Error('Incomplete media payload')
      i += n
    }
    return data
  } finally {
    closeSync(fd)
  }
}

export function idr(sample: Buffer) {
  let found = false
  for (let i = 0; i < sample.length; ) {
    if (sample.length - i < 5) return false
    const size = sample.readUInt32BE(i)
    if (size === 0 || i + size + 4 > sample.length) return false
    const type = sample[i + 4]! & 31
    if (type >= 1 && type < 5) return false
    if (type === 5) found = true
    i += size + 4
  }
  return found
}

function probe(file: string, film: Film, frames: number) {
  const fields =
    'stream=codec_name,width,height,pix_fmt,time_base,avg_frame_rate:packet=pts,dts,duration,size,pos,flags'
  const raw = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', fields, '-of', 'json=compact=1', file],
    { windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
  )
  const { streams, packets } = JSON.parse(raw) as { streams: Record<string, unknown>[]; packets: Packet[] }
  const v = streams[0]
  if (
    !v ||
    v.codec_name !== 'h264' ||
    v.width !== film.width ||
    v.height !== film.height ||
    v.pix_fmt !== 'yuv420p' ||
    v.avg_frame_rate !== film.fps + '/1' ||
    packets.length !== frames
  )
    throw Error('Unexpected video format, frame count or rate')
  const [a, b] = String(v.time_base).split('/').map(Number)
  const step = b! / (a! * film.fps)
  if (!Number.isSafeInteger(step) || step <= 0) throw Error('Time base cannot represent the film clock')
  const seen = new Uint8Array(frames)
  const firstDts = packets[0]!.dts
  for (const [i, p] of packets.entries()) {
    const n = p.pts / step
    if (
      !Number.isSafeInteger(n) ||
      n < 0 ||
      n >= frames ||
      seen[n] ||
      p.duration !== step ||
      p.dts !== firstDts + i * step
    )
      throw Error(`Invalid presentation or decode timestamp at packet ${i}`)
    seen[n] = 1
  }
  return { packets, step }
}

// With -show_data on a packet walk, ffprobe formats every compressed payload
// even when packet.data is excluded. Dump only the stream's AVC header.
function streamConfig(file: string) {
  const raw = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=extradata',
      '-show_data',
      '-of',
      'json',
      file,
    ],
    { windowsHide: true, encoding: 'utf8' }
  )
  return codecConfig(String(JSON.parse(raw).streams[0]?.extradata))
}

export function inspect(file: string, film: Film, frames: number) {
  probe(file, film, frames)
}

/** Use the muxer's sample table format. Never duplicate an inter-predicted packet on its own. */
export function split(file: string, film: Film, blocks: Block[]): Piece[] {
  const frames = blocks.reduce((n, b) => n + b.end - b.start, 0)
  const { packets, step } = probe(file, film, frames)
  const params = streamConfig(file)
  const totalBytes = statSync(file).size
  let i = 0
  return blocks.map((block) => {
    const length = block.end - block.start
    const samples = packets.slice(i, i + length)
    const offset = Number(samples[0]!.pos)
    const sampleSizes: number[] = [],
      syncSamples: number[] = [],
      order: number[] = []
    let bytes = 0
    for (const [j, p] of samples.entries()) {
      const relative = p.pts / step - i
      const size = Number(p.size)
      if (
        relative < 0 ||
        relative >= length ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        Number(p.pos) !== offset + bytes ||
        offset < 0 ||
        offset + bytes + size > totalBytes
      )
        throw new Incompatible('Samples cross a block boundary or are interleaved')
      if (p.flags.includes('K')) syncSamples.push(j + 1)
      sampleSizes.push(size)
      order.push(relative)
      bytes += size
    }
    if (syncSamples[0] !== 1 || !idr(read(file, offset, sampleSizes[0]!)))
      throw new Incompatible('Missing independent IDR at a block boundary')
    i += length
    const displayOrder = order.some((v, j) => v !== j) ? order : undefined
    return { file, offset, meta: { ...params, mdatBytes: bytes, sampleSizes, syncSamples, displayOrder } }
  })
}

export function payload(piece: Piece) {
  const data = read(piece.file, piece.offset, piece.meta.mdatBytes)
  if (piece.checksum && createHash('sha256').update(data).digest('hex') !== piece.checksum)
    throw Error('Cached segment changed during assembly')
  return data
}

/** The native path uses FFmpeg alone. With B frames disabled, PTS equals DTS. */
function remux(file: string, film: Film, pieces: Piece[], frames: number) {
  const tmp = file + '.h264'
  const fd = openSync(tmp, 'wx')
  try {
    try {
      const { sps, pps } = pieces[0]!.meta
      const marker = Buffer.of(0, 0, 0, 1)
      writeFileSync(fd, Buffer.concat([marker, sps, marker, pps]))
      for (const piece of pieces) {
        if (piece.meta.displayOrder) throw new Incompatible('Native blocks require zero reorder depth')
        const data = payload(piece)
        for (let p = 0; p < data.length; ) {
          if (data.length - p < 5) throw new Incompatible('Truncated AVC block')
          const size = data.readUInt32BE(p)
          if (!size || size + 4 > data.length - p) throw new Incompatible('Invalid AVC block')
          data.writeUInt32BE(1, p)
          p += size + 4
        }
        writeFileSync(fd, data)
      }
    } finally {
      closeSync(fd)
    }
    execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-n',
        '-f',
        'h264',
        '-r',
        String(film.fps),
        '-i',
        tmp,
        '-c:v',
        'copy',
        '-movflags',
        '+faststart',
        file,
      ],
      { windowsHide: true }
    )
    inspect(file, film, frames)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export async function assemble(file: string, film: Film, pieces: Piece[]) {
  const segments = pieces.map((p) => p.meta)
  const ref = segments[0]!
  if (segments.some((s) => !s.sps.equals(ref.sps) || !s.pps.equals(ref.pps)))
    throw new Incompatible('Mixed AVC parameter sets')
  const frames = segments.reduce((n, s) => n + s.sampleSizes.length, 0)
  if (film.backend === 'canvas') return remux(file, film, pieces, frames)
  const { computeFaststartReserve, patchFaststartHeader } = await import('seek2mp4')
  const reserveBytes = computeFaststartReserve({
    totalFrames: frames,
    segmentCount: pieces.length,
    reorders: segments.some((s) => !!s.displayOrder),
  })
  const fd = openSync(file, 'wx')
  let cursor = reserveBytes
  try {
    let previous: Piece | undefined
    let data: Buffer | undefined
    for (const piece of pieces) {
      if (piece !== previous) data = payload(piece)
      previous = piece
      let i = 0
      while (i < data!.length) {
        const n = writeSync(fd, data!, i, data!.length - i, cursor)
        if (!n) throw Error('Short write in MP4 assembly')
        cursor += n
        i += n
      }
    }
  } finally {
    closeSync(fd)
  }
  const { totalBytes } = patchFaststartHeader({
    outputPath: file,
    reserveBytes,
    segments,
    width: film.width,
    height: film.height,
    fps: film.fps,
  })
  if (totalBytes !== cursor || statSync(file).size !== cursor) throw Error('Unexpected MP4 size')
  inspect(file, film, frames)
}

export function decodeFrame(video: string, png: string, frame = 0) {
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-i',
      video,
      '-vf',
      'select=eq(n\\,' + frame + ')',
      '-frames:v',
      '1',
      '-update',
      '1',
      png,
    ],
    { windowsHide: true }
  )
}

// Regular MP4s have an indexed count. A fragmented stream can lack that
// index, so only pay for a full decoded count when the cheap probe is empty.
function comparisonCount(file: string) {
  function probeCount(decode: boolean) {
    const field = decode ? 'nb_read_frames' : 'nb_frames'
    const raw = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        ...(decode ? ['-count_frames'] : []),
        '-show_entries',
        'stream=' + field,
        '-of',
        'json',
        file,
      ],
      { encoding: 'utf8', windowsHide: true }
    )
    return JSON.parse(raw).streams[0]?.[field]
  }
  const count = probeCount(false)
  return Number(count === undefined || count === 'N/A' ? probeCount(true) : count)
}

export function compare(
  reference: string,
  candidate: string,
  frames: number,
  start: number,
  onDifference?: (frame: number) => void
) {
  // PSNR can repeat a missing tail or stop at the shorter input. Check both
  // MP4 sample counts independently before comparing the decoded frames.
  for (const file of [reference, candidate]) {
    if (comparisonCount(file) !== frames) throw Error('Unexpected video frame count for comparison')
  }
  const output = execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-i',
      reference,
      '-i',
      candidate,
      '-filter_complex',
      '[0:v:0][1:v:0]psnr=stats_file=-:shortest=1',
      '-an',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 }
  )
  const lines = output.trim().split(/\r?\n/)
  if (lines.length !== frames || lines.some((l) => !l.includes('psnr_avg:')))
    throw Error('Incomplete decoded frame comparison')
  const first: number[] = []
  let different = 0
  for (const [i, line] of lines.entries()) {
    if (!line.includes('psnr_avg:inf')) {
      different++
      onDifference?.(start + i)
      if (first.length < 12) first.push(start + i)
    }
  }
  return { frames, different, first, exact: different === 0 }
}
