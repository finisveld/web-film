import { resolve } from 'node:path'
import { CacheStore, configure, storage } from './store.js'

export function manageCache(
  command: string | undefined,
  value: string | undefined,
  options: {
    directory?: string
    maxGiB?: number
    targetGiB?: number
    minFreeGiB?: number
    apply?: boolean
  } = {}
) {
  const settings = storage(options.directory)
  const bytes = (value: number | undefined, defaultValue: number) =>
    value === undefined ? defaultValue : Math.round(value * 1024 ** 3)
  if (command === 'configure') {
    if (!options.directory) throw Error('Use --cache with a machine-local directory')
    return configure({
      directory: resolve(options.directory),
      maxBytes: bytes(options.maxGiB, settings.maxBytes),
      targetBytes: bytes(options.targetGiB, settings.targetBytes),
      minFreeBytes: bytes(options.minFreeGiB, settings.minFreeBytes),
    })
  }
  const store = new CacheStore(settings)
  try {
    switch (command) {
      case undefined:
      case 'stats':
        return store.stats()
      case 'pin':
      case 'unpin':
        return store.pin(value ?? '', command === 'pin')
      case 'prune':
      case 'gc':
        return store.prune(bytes(options.targetGiB, settings.targetBytes), !options.apply)
      case 'verify':
        return store.verify(!!options.apply)
      case 'recover':
        return store.recover(value ?? '')
      default:
        throw Error('Unknown cache command')
    }
  } finally {
    store.close()
  }
}
