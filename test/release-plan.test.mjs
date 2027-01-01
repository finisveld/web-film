import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { main, planRelease } from '../scripts/release-plan.mjs'

const name = '@finisveld/web-film'

function manifest(version) {
  return {
    name,
    version,
    repository: {
      type: 'git',
      url: 'git+https://github.com/finisveld/web-film.git',
    },
    publishConfig: { access: 'public' },
  }
}

function metadata(latest, ...others) {
  const versions = {}
  for (const version of [latest, ...others]) {
    versions[version] = { name, version }
  }
  return { name, versions, 'dist-tags': { latest } }
}

function reply(body, status = 200) {
  return async () => Response.json(body, { status })
}

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'release-plan-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

test('rejects invalid manifests before contacting npm', async () => {
  const pkg = manifest('1.2.3')
  const fetchImpl = () => assert.fail('Unexpected fetch')
  const check = (changes, error) => assert.rejects(planRelease({ ...pkg, ...changes }, { fetchImpl }), error)

  await check({ name: 'web-film' }, /name/)
  await check({ repository: pkg.repository.url }, /repository/)
  await check({ repository: { ...pkg.repository, type: 'svn' } }, /repository/)
  await check({ repository: { type: 'git', url: 'other' } }, /repository/)
  await check({ private: true }, /public/)
  await check({ publishConfig: undefined }, /public/)
  await check({ publishConfig: { access: 'restricted' } }, /public/)
  for (const version of [
    undefined,
    ['1.2.3'],
    'v1.2.3',
    '1.2',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-beta.1',
    '1.2.3-rc',
    '1.2.3-rc.01',
    '1.2.3+build',
    '1.2.3-rc.1+build',
    '1.2.3\nshould_publish=true',
  ]) {
    await check({ version }, /version/)
  }
})

test('a definitive npm 404 allows a first stable release', async (t) => {
  const cwd = await workspace(t)
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/@finisveld%2fweb-film')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    return Response.json({ error: 'Not found' }, { status: 404 })
  }
  assert.deepEqual(await planRelease(manifest('0.0.0'), { cwd, fetchImpl }), {
    name,
    version: '0.0.0',
    tag: 'latest',
    alreadyPublished: false,
  })
})

test('protects latest numerically without blocking next or reruns', async (t) => {
  const cwd = await workspace(t)
  const fetchImpl = reply(metadata('1.10.2', '1.9.0'))
  const plan = (version) => planRelease(manifest(version), { cwd, fetchImpl })
  for (const version of ['0.99.99', '1.9.99', '1.10.1']) {
    await assert.rejects(plan(version), /latest backwards/)
  }
  assert.equal((await plan('1.10.10')).tag, 'latest')
  assert.equal((await plan('2.0.0')).alreadyPublished, false)
  assert.equal((await plan('1.9.0')).alreadyPublished, true)
  assert.equal((await plan('1.10.2')).alreadyPublished, true)
  assert.equal((await plan('1.9.1-rc.0')).tag, 'next')
})

test('allows stable promotion from an RC or a next-only package', async (t) => {
  const cwd = await workspace(t)
  const data = metadata('1.2.3-rc.10')
  const plan = () => planRelease(manifest('1.2.3'), { cwd, fetchImpl: reply(data) })
  assert.equal((await plan()).tag, 'latest')
  data['dist-tags'] = { next: '1.2.3-rc.10' }
  assert.equal((await plan()).alreadyPublished, false)
})

test('checks the packed bytes against the exact published version', async (t) => {
  const cwd = await workspace(t)
  const pkg = manifest('1.2.3')
  const data = metadata('2.0.0', pkg.version)
  const options = { cwd, fetchImpl: reply(data) }
  const path = join(cwd, 'finisveld-web-film-1.2.3.tgz')
  const bytes = Buffer.from([0, 255, 1, 2])
  await writeFile(path, bytes)
  await assert.rejects(planRelease(pkg, options), /integrity/)
  data.versions[pkg.version].dist = {
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  }
  assert.equal((await planRelease(pkg, options)).alreadyPublished, true)
  await writeFile(path, 'changed')
  await assert.rejects(planRelease(pkg, options), /integrity/)
})

test('fails closed on network errors and ambiguous responses', async (t) => {
  const cwd = await workspace(t)
  const pkg = manifest('1.2.3')
  const plan = (fetchImpl) => planRelease(pkg, { cwd, fetchImpl })
  const offline = async () => {
    throw new Error('offline')
  }
  await assert.rejects(plan(offline), /offline/)
  for (const status of [201, 302, 401, 403, 429, 500]) {
    await assert.rejects(plan(reply(metadata('1.0.0'), status)), /HTTP/)
  }
  await assert.rejects(plan(reply({ error: 'proxy' }, 404)), /404/)
  await assert.rejects(
    plan(async () => new Response('Not found', { status: 404 })),
    /404/
  )
  const headers = { 'Content-Type': 'application/json' }
  await assert.rejects(
    plan(async () => new Response('{', { headers })),
    SyntaxError
  )
})

test('rejects incomplete or contradictory npm metadata', async (t) => {
  const cwd = await workspace(t)
  const data = metadata('1.0.0')
  for (const body of [
    null,
    { ...data, name: 'other' },
    { ...data, error: 'unexpected' },
    { ...data, versions: [] },
    { name, versions: {}, 'dist-tags': {} },
    { ...data, versions: { '1.0.0': null } },
    { ...data, versions: { '1.0.0': { name, version: '2.0.0' } } },
    { ...data, 'dist-tags': undefined },
    { ...data, 'dist-tags': { latest: '1.2.3' } },
    metadata('not-semver'),
  ]) {
    await assert.rejects(
      planRelease(manifest('1.2.3-rc.1'), { cwd, fetchImpl: reply(body) }),
      /registry|version/
    )
  }
})

test('CLI appends Actions outputs only after a successful plan', async (t) => {
  const cwd = await workspace(t)
  const output = join(cwd, 'outputs')
  const pkg = manifest('1.2.3-rc.12')
  await writeFile(join(cwd, 'package.json'), JSON.stringify(pkg))
  await writeFile(output, 'previous=value\n')
  const options = { cwd, output, args: ['--tarball', 'packed.tgz'] }
  const fetchImpl = reply(metadata('1.2.0', pkg.version))
  await assert.rejects(main({ ...options, fetchImpl }), { code: 'ENOENT' })
  await writeFile(join(cwd, 'packed.tgz'), 'synthetic tarball')
  await assert.rejects(main({ ...options, fetchImpl }), /integrity/)
  assert.equal(await readFile(output, 'utf8'), 'previous=value\n')

  await main({ ...options, fetchImpl: reply(metadata('1.2.0')) })
  assert.deepEqual((await readFile(output, 'utf8')).split('\n'), [
    'previous=value',
    'name=@finisveld/web-film',
    'version=1.2.3-rc.12',
    'tag=next',
    'already_published=false',
    'should_publish=true',
    '',
  ])
  await main({ cwd, output, args: [], fetchImpl })
  assert.match(await readFile(output, 'utf8'), /already_published=true\nshould_publish=false\n$/)
})
