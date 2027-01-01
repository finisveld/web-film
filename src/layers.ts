/**
 * Synchronous LRU for static drawing surfaces. Include every pixel-affecting
 * input in a stable Map key, e.g. JSON.stringify(['grid', width, height, theme]).
 * The cache does not inspect scene or frame data.
 *
 * The limit and costs (e.g. pixelWidth * pixelHeight * 4) must be positive safe
 * integers. Oversized layers throw before drawing. A changed cost rebuilds the
 * layer. Give each entry an independently owned surface. Never return a surface
 * still owned by the cache. Dispose only the retired value passed to the callback.
 * Disposal failures are reported after the change, without rolling it back.
 *
 * Factories and disposers can read size and bytes, but must not call get
 * (even a hit changes recency), invalidate or clear on this cache.
 */
export function createLayerCache<T, K = string>(maxBytes: number, dispose?: (layer: T) => void) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw RangeError('Invalid layer cache byte limit')
  const entries = new Map<K, { value: T; bytes: number }>()
  let bytes = 0
  let inCallback = false

  function checkMutable() {
    if (inCallback) throw Error('Reentrant layer cache mutation')
  }

  function runCallback<R>(callback: () => R): R {
    inCallback = true
    try {
      return callback()
    } finally {
      inCallback = false
    }
  }

  function remove(key: K, retired: T[]) {
    const entry = entries.get(key)
    if (!entry) return false
    entries.delete(key)
    bytes -= entry.bytes
    if (dispose) retired.push(entry.value)
    return true
  }

  // Commit the cache change before running user code, and attempt every cleanup.
  function release(retired: T[]) {
    if (!dispose || !retired.length) return
    const errors: unknown[] = []
    for (const layer of retired) {
      try {
        runCallback(() => dispose(layer))
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Layer disposal failed')
  }

  return {
    get size() {
      return entries.size
    },
    get bytes() {
      return bytes
    },
    get(key: K, cost: number, factory: () => T): T {
      checkMutable()
      if (!Number.isSafeInteger(cost) || cost < 1 || cost > maxBytes)
        throw RangeError('Layer byte cost must be a positive integer within the cache limit')

      const hit = entries.get(key)
      if (hit?.bytes === cost) {
        // Map iteration runs from least to most recently used.
        entries.delete(key)
        entries.set(key, hit)
        return hit.value
      }

      // A failed draw must not displace any usable layers.
      const value = runCallback(factory)
      const retired: T[] = []
      remove(key, retired)
      for (const oldest of entries.keys()) {
        if (bytes <= maxBytes - cost) break
        remove(oldest, retired)
      }
      entries.set(key, { value, bytes: cost })
      bytes += cost
      release(retired)
      return value
    },
    invalidate(key: K) {
      checkMutable()
      const retired: T[] = []
      const found = remove(key, retired)
      release(retired)
      return found
    },
    clear() {
      checkMutable()
      const retired: T[] = []
      for (const key of entries.keys()) remove(key, retired)
      release(retired)
    },
  }
}
