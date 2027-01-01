import { Worker } from 'node:worker_threads'
import type { Film } from './plan.js'

type Paint = {
  frame: number
  slot?: Slot
  resolve(pixels: Uint8Array): void
  reject(error: unknown): void
}

type Slot = {
  worker: Worker
  state: 'starting' | 'ready' | 'stopping'
  paint?: Paint
  exited: Promise<void>
}

export function createPaintPool(film: Film, dir: string, workers: number) {
  if (!Number.isSafeInteger(workers) || workers < 1) throw RangeError('Expected a positive worker count')
  const slots = new Set<Slot>()
  const pending = new Set<Paint>()
  // Reuse only after the ordered writer has released its input. The worker
  // can already be painting a different frame when that happens.
  const spare: Uint8Array<ArrayBuffer>[] = []
  let closing: Promise<void> | undefined
  let closeError: unknown

  function stop(slot: Slot) {
    if (slot.state === 'stopping') return
    slot.state = 'stopping'
    // User code may be stuck in startup, drawing, or disposal.
    const timer = setTimeout(() => void slot.worker.terminate(), 1000)
    slot.worker.once('exit', () => clearTimeout(timer))
    try {
      slot.worker.postMessage('close')
    } catch {
      void slot.worker.terminate()
    }
  }

  function send(slot: Slot) {
    if (slot.state !== 'ready' || !slot.paint) return
    try {
      const rgba = spare.pop()
      slot.worker.postMessage({ frame: slot.paint.frame, rgba }, rgba ? [rgba.buffer] : [])
    } catch (error) {
      slot.paint.reject(error)
      stop(slot)
    }
  }

  function start(): Slot {
    const worker = new Worker(new URL('./paint-worker.js', import.meta.url), {
      workerData: { film, dir },
    })
    const slot: Slot = {
      worker,
      state: 'starting',
      exited: new Promise<void>((resolve) => worker.once('exit', () => resolve())),
    }
    slots.add(slot)
    worker.on('message', (reply: 'ready' | 'closed' | Uint8Array | Error) => {
      if (reply === 'closed') {
        // Disposal finished; don't let unrelated handles keep this thread alive.
        void worker.terminate()
      } else if (slot.state === 'stopping') {
        return
      } else if (reply === 'ready') {
        slot.state = 'ready'
        send(slot)
      } else if (reply instanceof Uint8Array) {
        slot.paint?.resolve(reply)
        dispatch()
      } else {
        slot.paint?.reject(reply)
        stop(slot)
      }
    })
    worker.on('messageerror', (error) => {
      slot.paint?.reject(error)
      stop(slot)
    })
    worker.on('error', (error) => {
      if (closing) closeError ??= error
      slot.state = 'stopping'
      slot.paint?.reject(error)
    })
    worker.once('exit', (code) => {
      slots.delete(slot)
      slot.paint?.reject(Error('Paint worker exited unexpectedly with code ' + code))
      dispatch()
    })
    return slot
  }

  function dispatch() {
    // A cancelled worker still counts against the limit until its exit event.
    for (const job of pending) {
      if (job.slot) continue
      let slot = [...slots].find((s) => !s.paint && s.state === 'ready')
      if (!slot && slots.size >= workers) return
      try {
        slot ??= start()
      } catch (error) {
        job.reject(error)
        continue
      }
      job.slot = slot
      slot.paint = job
      send(slot)
    }
  }

  function paint(frame: number, signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      signal?.throwIfAborted()
      if (closing) throw Error('Paint pool is closed')
      if (pending.size >= workers) throw Error('Paint pool is full')
      const job: Paint = {
        frame,
        resolve(pixels) {
          release()
          resolve(pixels)
        },
        reject(error) {
          release()
          reject(error)
        },
      }
      function release() {
        signal?.removeEventListener('abort', abort)
        pending.delete(job)
        if (job.slot) delete job.slot.paint
      }
      function abort() {
        if (job.slot) stop(job.slot)
        job.reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      pending.add(job)
      dispatch()
    })
  }

  function close() {
    if (!closing) {
      closing = Promise.all([...slots].map((slot) => slot.exited)).then(() => {
        if (closeError) throw closeError
      })
      for (const job of pending) job.reject(Error('Paint pool is closed'))
      for (const slot of slots) stop(slot)
    }
    return closing
  }

  function recycle(bytes: Uint8Array) {
    if (!closing && spare.length < workers && bytes.buffer instanceof ArrayBuffer)
      spare.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  }

  return { paint, recycle, close }
}
