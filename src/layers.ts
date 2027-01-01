/**
 * Synchronous LRU for static drawing surfaces. Include every pixel-affecting
 * input in a stable Map key, e.g. JSON.stringify(['grid', width, height, theme]).
 * The cache does not inspect scene or frame data.
 *
 * The limit and costs (e.g. pixelWidth * pixelHeight * 4) must be positive safe
 * integers. Oversized layers throw before drawing. A changed cost rebuilds the
 * layer. The cache owns each factory result until replacement, eviction,
 * invalidation or clear(). Disposal failures are reported after the change.
 */
export function createLayerCache<T, K = string>(maxBytes: number, dispose?: (layer: T) => void) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw RangeError('Invalid layer cache byte limit')
  const entries = new Map<K, { value: T; bytes: number }>()
  let bytes = 0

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
        dispose(layer)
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
      const value = factory()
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
      const retired: T[] = []
      const found = remove(key, retired)
      release(retired)
      return found
    },
    clear() {
      const retired: T[] = []
      for (const key of entries.keys()) remove(key, retired)
      release(retired)
    },
  }
}
