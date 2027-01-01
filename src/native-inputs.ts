import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'

interface Package {
  version?: string
  resolved?: string
  integrity?: string
  link?: boolean
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  optionalDependencies?: Record<string, string>
}

// Follow installed npm packages from the emitted imports. Include the runtime files themselves
// so a changed native binding or a package loading internal code cannot silently reuse old pixels.
export function narrowNativeInputs(root: string, imports: readonly string[]) {
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8'))
  const selected = new Map<string, Package>()
  const files: string[] = []
  function collect(path: string) {
    for (const e of readdirSync(join(root, path), { withFileTypes: true })) {
      if (e.name === 'node_modules') continue
      const key = path + '/' + e.name
      if (e.isDirectory()) collect(key)
      else if (e.isFile()) files.push(key)
      else throw Error('Unsupported package layout')
    }
  }
  try {
    const lock = read('package-lock.json')
    if (lock.lockfileVersion !== 3 || !lock.packages) return
    const packages: Record<string, Package> = lock.packages
    function visit(parent: string, name: string, optional: boolean): boolean {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) return false
      let key
      for (;;) {
        key = (parent ? parent + '/' : '') + 'node_modules/' + name
        if (existsSync(join(root, key))) break
        if (!parent) return optional
        parent = parent.split('/node_modules/').slice(0, -1).join('/node_modules/')
      }
      if (selected.has(key)) return true
      const entry = packages[key]
      if (
        !entry?.version ||
        !entry.integrity ||
        !entry.resolved ||
        entry.link ||
        lstatSync(join(root, key)).isSymbolicLink()
      )
        return false
      const pkg: Package = read(key + '/package.json')
      if (pkg.version !== entry.version) return false
      selected.set(key, { version: entry.version, integrity: entry.integrity, resolved: entry.resolved })
      collect(key)
      for (const dep of Object.keys({
        ...pkg.peerDependencies,
        ...pkg.dependencies,
        ...pkg.optionalDependencies,
      })) {
        const optional =
          Object.hasOwn(pkg.optionalDependencies ?? {}, dep) || !!pkg.peerDependenciesMeta?.[dep]?.optional
        if (!visit(key, dep, optional)) return false
      }
      return true
    }
    for (const specifier of imports) {
      if (isBuiltin(specifier)) continue
      if (
        !visit(
          '',
          specifier
            .split('/')
            .slice(0, specifier.startsWith('@') ? 2 : 1)
            .join('/'),
          false
        )
      )
        return
    }
    const records = Object.fromEntries([...selected.keys()].sort().map((k) => [k, selected.get(k)]))
    return {
      files: files.sort(),
      lock: selected.size ? JSON.stringify({ lockfileVersion: 3, packages: records }) : undefined,
    }
  } catch {
    // Nonstandard lock layouts retain the conservative full lockfile dependency.
    return undefined
  }
}
