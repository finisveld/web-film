// Run offline with: node scripts/check-release.mjs [package-directory]
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const registry = 'https://registry.npmjs.org'
const publishedDeps = ['dependencies', 'optionalDependencies', 'peerDependencies']
const lockedMaps = [...publishedDeps, 'devDependencies', 'peerDependenciesMeta', 'engines']

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLocal(spec) {
  const localProtocol = /^(?:file|git\+file|link|workspace|portal|catalog|local|path):/i
  const localPath = /^(?:[\\/]|[a-z]:|(?:\.{1,2}|~)(?:[\\/]|$))/i
  if (localProtocol.test(spec) || localPath.test(spec)) return true

  // Allow remote URLs, npm aliases and GitHub owner/repo shorthand.
  if (/^[a-z][\w+.-]*:|^git@/i.test(spec)) return false
  const [path] = spec.split('#', 1)
  return /\\|\/.*\/|\.(?:tgz|tar|tar\.gz)$/i.test(path)
}

function checkPackage(pkg, errors) {
  if (pkg.name !== '@finisveld/web-film') {
    errors.push('package.json name must be @finisveld/web-film')
  }
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
    errors.push('package.json version is required')
  }
  if (pkg.private !== undefined && pkg.private !== false) {
    errors.push('package.json must not be private')
  }
  if (pkg.publishConfig?.access !== 'public') {
    errors.push('publishConfig.access must be public')
  }
  if (![registry, `${registry}/`].includes(pkg.publishConfig?.registry)) {
    errors.push(`publishConfig.registry must be ${registry}/`)
  }
  if (pkg.engines?.node !== '>=22.14.0') {
    errors.push('engines.node must be ">=22.14.0"')
  }
  if (pkg.license !== 'MIT') errors.push('package.json license must be MIT')

  const peer = pkg.peerDependencies?.seek2mp4
  if (typeof peer !== 'string' || !peer.trim() || peer !== pkg.devDependencies?.seek2mp4) {
    errors.push('peerDependencies.seek2mp4 must match devDependencies.seek2mp4')
  }
  if (pkg.peerDependenciesMeta?.seek2mp4?.optional !== true) {
    errors.push('peerDependenciesMeta.seek2mp4.optional must be true')
  }
  if (pkg.dependencies?.seek2mp4 !== undefined || pkg.optionalDependencies?.seek2mp4 !== undefined) {
    errors.push('seek2mp4 must remain a peer, not a production dependency')
  }

  for (const field of publishedDeps) {
    if (pkg[field] === undefined) continue
    if (!isObject(pkg[field])) {
      errors.push(`package.json ${field} must be an object`)
      continue
    }
    for (const [name, spec] of Object.entries(pkg[field])) {
      if (typeof spec !== 'string' || !spec.trim() || isLocal(spec.trim())) {
        errors.push(`${field}.${name} must have a non-local dependency spec`)
      }
    }
  }
}

function checkLock(pkg, lock, errors) {
  if (lock.lockfileVersion !== 3) {
    errors.push('package-lock.json lockfileVersion must be 3')
  }
  for (const field of ['name', 'version']) {
    if (lock[field] !== pkg[field]) {
      errors.push(`package-lock.json ${field} must match package.json`)
    }
  }
  const root = lock.packages?.['']
  if (!isObject(root)) {
    errors.push('package-lock.json must contain a packages[""] root object')
    return
  }
  for (const field of ['name', 'version', ...lockedMaps]) {
    // npm may omit empty dependency maps. Key order is not significant.
    const { [field]: actual = {} } = root
    const { [field]: expected = {} } = pkg
    if (!isDeepStrictEqual(actual, expected)) {
      errors.push(`package-lock.json packages[""].${field} must match package.json`)
    }
  }
}

export function checkRelease(directory = process.cwd()) {
  const errors = []

  function read(name) {
    try {
      return readFileSync(join(directory, name), 'utf8')
    } catch (error) {
      errors.push(`Cannot read ${name} (${error.code})`)
    }
  }

  function readJson(name) {
    const text = read(name)
    if (text === undefined) return
    try {
      const data = JSON.parse(text)
      if (isObject(data)) return data
      errors.push(`${name} must contain a JSON object`)
    } catch {
      errors.push(`${name} is not valid JSON`)
    }
  }

  const pkg = readJson('package.json')
  const lock = readJson('package-lock.json')
  const license = read('LICENSE')
  if (pkg) checkPackage(pkg, errors)
  if (pkg && lock) checkLock(pkg, lock, errors)
  const mit = /^(?:The )?MIT License\b|^Permission is hereby granted, free of charge/im
  if (license !== undefined && !mit.test(license.trim())) {
    errors.push('LICENSE must contain the MIT license')
  }
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = checkRelease(process.argv[2])
  if (errors.length) {
    console.error('Release preflight failed:')
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    console.log('Release preflight passed.')
  }
}
