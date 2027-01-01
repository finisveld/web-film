import { execFileSync } from 'node:child_process'
const branch = process.argv[2]
if (!/^release\/web-film-\d+\.\d+\.\d+(?:-rc\.\d+)?-[a-f0-9]{10}$/.test(branch ?? ''))
  throw Error('Expected a branch printed by Prepare release')
const repo = 'finisveld/web-film'
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', windowsHide: true }).trim()
const open = gh(
  'pr',
  'list',
  '-R',
  repo,
  '--head',
  branch,
  '--base',
  'main',
  '--json',
  'url',
  '--jq',
  '.[0].url // ""'
)
if (open) console.log(open)
else {
  const sha = gh('api', 'repos/' + repo + '/commits/main', '--jq', '.sha')
  if (!sha.startsWith(branch.slice(-10))) throw Error('Main advanced. Prepare a fresh release.')
  const diff = JSON.parse(gh('api', 'repos/' + repo + '/compare/main...' + branch))
  if (
    diff.ahead_by !== 1 ||
    diff.behind_by !== 0 ||
    !diff.files?.some((f) => f.filename === 'package.json') ||
    diff.files.some(
      (f) =>
        !['package.json', 'package-lock.json', 'CHANGELOG.md'].includes(f.filename) &&
        !/^\.changeset\/(?:pre\/)?[^/]+\.md$/.test(f.filename) &&
        f.filename !== '.changeset/pre.json'
    )
  )
    throw Error('Unexpected release branch contents')
  console.log(
    gh(
      'pr',
      'create',
      '-R',
      repo,
      '--head',
      branch,
      '--base',
      'main',
      '--title',
      'Release Web Film ' + branch.slice(17, -11),
      '--body',
      'Review the changelog, package version and lockfile. Merging triggers the checked npm release.'
    )
  )
}
