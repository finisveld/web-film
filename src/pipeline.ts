/**
 * Paint concurrently and send in iteration order. A frame holds its slot until
 * send releases the bytes, so concurrency 1 is safe for a shared Canvas buffer.
 * On failure or abort, stop scheduling work without waiting for stuck callbacks.
 */
export async function pipeline(
  frames: Iterable<number>,
  concurrency: number,
  paint: (frame: number) => Promise<Uint8Array>,
  send: (bytes: Uint8Array) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError('concurrency must be a positive safe integer')
  signal?.throwIfAborted()

  let pending = 0
  let tail = Promise.resolve()
  let failure: { reason: unknown } | undefined
  let wake: (() => void) | undefined

  // Only the producer waits. Any failure must wake it, even if the first
  // frame is still painting or blocked in send.
  function waitForProgress() {
    return new Promise<void>((resolve) => {
      wake = resolve
    })
  }

  function notify() {
    wake?.()
    wake = undefined
  }

  function stop(reason: unknown) {
    failure ??= { reason }
    notify()
  }
  const abort = () => stop(signal?.reason)

  async function render(frame: number, previous: Promise<void>) {
    try {
      // Start paint immediately; only the writes depend on the previous frame.
      const bytes = await paint(frame)
      await previous
      if (failure) return
      await send(bytes)
      pending--
      notify()
    } catch (error) {
      stop(error)
    }
  }

  signal?.addEventListener('abort', abort)
  try {
    for (const frame of frames) {
      if (failure) break
      pending++
      tail = render(frame, tail)
      if (!failure && pending === concurrency) await waitForProgress()
      if (failure) break
    }
    while (!failure && pending > 0) await waitForProgress()
  } catch (error) {
    // A throwing iterator must also prevent outstanding paints from writing.
    stop(error)
  } finally {
    signal?.removeEventListener('abort', abort)
  }
  if (failure) throw failure.reason
}
