import { on } from 'node:events'
import { parentPort, workerData } from 'node:worker_threads'
import { surface } from './canvas.js'
import type { Film } from './plan.js'

if (!parentPort) throw Error('Expected a paint worker port')
const { film, dir } = workerData as { film: Film; dir: string }
// Queue close behind any in-progress seek; never dispose a surface mid-draw.
const requests = on(parentPort, 'message')
const { canvas, player } = await surface(film, dir)
try {
  parentPort.postMessage('ready')
  for await (const [request] of requests) {
    if (request === 'close') break
    const { frame, rgba } = request as { frame: number; rgba?: Uint8Array<ArrayBuffer> }
    if (typeof frame !== 'number') throw Error('Expected a frame number')
    await player.seekFrame(frame)
    const pixels = canvas.data()
    if (pixels.byteLength !== film.width * film.height * 4) throw Error('Expected a packed RGBA surface')
    // Even Buffer.slice() can alias the live canvas. Transfer only our own copy.
    const output = rgba ?? new Uint8Array(pixels.byteLength)
    output.set(pixels)
    parentPort.postMessage(output, [output.buffer])
  }
} catch (error) {
  // Report the drawing failure before attempting asynchronous cleanup.
  parentPort.postMessage(error instanceof Error ? error : Error(String(error)))
} finally {
  try {
    await player.close()
  } finally {
    await canvas.dispose?.()
  }
}
parentPort.postMessage('closed')
parentPort.close()
