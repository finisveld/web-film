import { build } from 'esbuild'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Ship the optional workstation as a single browser module. Consumers of the CLI
// and the framework-free player never have to resolve the editor's React tree.
const result = await build({
  entryPoints: { 'studio-client': 'src/studio/client.ts', studio: 'src/studio.css' },
  bundle: true,
  outdir: 'dist',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  metafile: true,
  write: false,
  legalComments: 'inline',
})
const deps = new Set()
for (const path of Object.keys(result.metafile.inputs)) {
  const match = path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)
  if (match) deps.add(match[1])
}
const notices = new Map()
for (const name of [...deps].sort()) {
  const dir = join('node_modules', name)
  const license = readdirSync(dir).find((n) => /^licen[sc]e(\.md|\.txt)?$/i.test(n))
  if (!license) throw Error('No license found for ' + name)
  const text = readFileSync(join(dir, license), 'utf8').trim()
  notices.set(text, [...(notices.get(text) ?? []), name])
}
const terms = [...notices].map(([text, names]) => names.join(', ') + '\n' + text).join('\n\n')
for (const f of result.outputFiles) {
  const notice = f.path.endsWith('.js')
    ? '\n/*!\n' +
      readFileSync('scripts/shadcn.LICENSE', 'utf8') +
      '\n' +
      terms.replaceAll('*/', '* /') +
      '\n*/\n'
    : ''
  writeFileSync(f.path, f.text + notice)
}
