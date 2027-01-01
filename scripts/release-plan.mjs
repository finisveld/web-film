// From the package root: node scripts/release-plan.mjs [--tarball path]
// Without --tarball, check the default npm pack filename if present.
import { createHash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const name = '@finisveld/web-film'
const repository = 'git+https://github.com/finisveld/web-film.git'
const registryUrl = `https://registry.npmjs.org/${name.replace('/', '%2f')}`
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/

function parseVersion(value, source) {
  const match = typeof value === 'string' && semver.exec(value)
  if (!match) {
    throw new Error(`Expected ${source} version X.Y.Z or X.Y.Z-rc.N`)
  }
  return {
    version: value,
    core: match.slice(1, 4).map(BigInt),
    rc: match[4] === undefined ? null : BigInt(match[4]),
  }
}

function isEarlier(candidate, current) {
  for (const [i, part] of candidate.core.entries()) {
    if (part !== current.core[i]) return part < current.core[i]
  }
  // A stable release sorts after every RC of the same core.
  if (candidate.rc === null) return false
  return current.rc === null || candidate.rc < current.rc
}

function validatePackage(pkg) {
  if (pkg?.name !== name) throw new Error(`Expected package name ${name}`)
  if (pkg.repository?.type !== 'git' || pkg.repository.url !== repository) {
    throw new Error(`Expected git repository ${repository}`)
  }
  if (pkg.private || pkg.publishConfig?.access !== 'public') {
    throw new Error('Expected a non-private package with publishConfig.access set to public')
  }
  return parseVersion(pkg.version, 'package')
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readRegistry(fetchImpl) {
  const response = await fetchImpl(registryUrl, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (
    response.redirected ||
    ![200, 404].includes(response.status) ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type'))
  ) {
    throw new Error(`Unexpected npm response (HTTP ${response.status})`)
  }

  const data = await response.json()
  // A proxy's 404 is not evidence that the package is available.
  if (response.status === 404) {
    if (data?.error === 'Not found' && Object.keys(data).length === 1) {
      return { versions: {} }
    }
    throw new Error('Ambiguous npm registry 404')
  }

  const versions = data?.versions
  const tags = data?.['dist-tags']
  if (
    data?.name !== name ||
    Object.hasOwn(data, 'error') ||
    !isRecord(versions) ||
    !Object.keys(versions).length ||
    !isRecord(tags) ||
    Object.values(tags).some((v) => typeof v !== 'string' || !Object.hasOwn(versions, v))
  ) {
    throw new Error('Invalid or incomplete npm registry metadata')
  }
  for (const [version, entry] of Object.entries(versions)) {
    if (!isRecord(entry) || entry.name !== name || entry.version !== version) {
      throw new Error('Inconsistent npm registry version metadata')
    }
  }
  const parseTag = (tag) => (Object.hasOwn(tags, tag) ? parseVersion(tags[tag], `npm ${tag}`) : null)
  return { versions, latest: parseTag('latest'), next: parseTag('next') }
}

async function tarballIntegrity(cwd, version, tarball) {
  const file = tarball ?? `finisveld-web-film-${version}.tgz`
  try {
    const bytes = await readFile(resolve(cwd, file))
    return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  } catch (error) {
    if (tarball === undefined && error.code === 'ENOENT') return undefined
    throw error
  }
}

export async function planRelease(pkg, { cwd = process.cwd(), tarball, fetchImpl = fetch } = {}) {
  const candidate = validatePackage(pkg)
  const { version, rc } = candidate
  const tag = rc === null ? 'latest' : 'next'
  const integrity = await tarballIntegrity(cwd, version, tarball)
  const { versions, latest, next } = await readRegistry(fetchImpl)
  const alreadyPublished = Object.hasOwn(versions, version)
  if (alreadyPublished && integrity && versions[version].dist?.integrity !== integrity) {
    throw new Error(`Missing or mismatched integrity for ${name}@${version}`)
  }

  // Retries of published versions never retag. Stable promotion ignores next.
  if (!alreadyPublished) {
    const current = tag === 'latest' ? latest : next
    if (current && isEarlier(candidate, current)) {
      throw new Error(`Refusing to move ${tag} backwards from ${current.version} to ${version}`)
    }
    // A stable publish can leave next pointing at an older RC (or absent).
    if (tag === 'next' && latest && isEarlier(candidate, latest)) {
      throw new Error(`Refusing to publish ${version} on next behind latest ${latest.version}`)
    }
  }
  return { name, version, tag, alreadyPublished }
}

export async function main({
  args = process.argv.slice(2),
  cwd = process.cwd(),
  output = process.env.GITHUB_OUTPUT,
  fetchImpl,
} = {}) {
  const [flag, tarball] = args
  if (args.length && (flag !== '--tarball' || !tarball || args.length > 2)) {
    throw new Error('Usage: node scripts/release-plan.mjs [--tarball path]')
  }
  const pkg = JSON.parse(await readFile(resolve(cwd, 'package.json'), 'utf8'))
  const plan = await planRelease(pkg, { cwd, tarball, fetchImpl })
  const lines = [
    `name=${plan.name}`,
    `version=${plan.version}`,
    `tag=${plan.tag}`,
    `already_published=${plan.alreadyPublished}`,
    `should_publish=${!plan.alreadyPublished}`,
  ].join('\n')
  if (output) await appendFile(output, `${lines}\n`)
  else console.log(lines)
}

if (import.meta.filename === process.argv[1]) {
  try {
    await main()
  } catch (error) {
    console.error(`Release plan failed: ${error.message}`)
    process.exitCode = 1
  }
}
