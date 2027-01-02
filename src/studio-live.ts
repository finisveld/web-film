import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync, statSync, unwatchFile, watchFile } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { build } from 'esbuild'
import { integer } from './plan.js'
import type { StudioConfig, StudioEdits } from './studio-runtime.js'
import { waveforms } from './studio-media.js'

function projectFile(dir: string, name: string) {
  const path = realpathSync(resolve(dir, name))
  const local = relative(realpathSync(dir), path)
  if (isAbsolute(name) || isAbsolute(local) || local.startsWith('..' + sep) || !statSync(path).isFile())
    throw Error('Expected a source file in the Studio project')
  return path
}

async function openSource(path: string) {
  let command = 'code'
  if (process.platform === 'win32') {
    // code.cmd would require a shell. Launch the editor directly.
    const candidates = [
      ...(process.env.PATH ?? '')
        .split(delimiter)
        .filter((bin) => isAbsolute(bin) && existsSync(join(bin, 'code.cmd')))
        .map((bin) => resolve(bin, '..', 'Code.exe')),
      ...[process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]
        .filter((dir): dir is string => !!dir)
        .map((dir) => join(dir, 'Microsoft VS Code', 'Code.exe')),
    ]
    const exe = candidates.find((path) => existsSync(path))
    if (!exe) throw Error('Install Visual Studio Code or open the source in your editor')
    command = exe
  }
  const child = spawn(command, ['--reuse-window', path], {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  })
  await once(child, 'spawn')
  child.unref()
}

function loopback(href: string) {
  const url = new URL(href)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw Error('A Studio page must be served on loopback')
  return url.href
}

export function createLive(config: StudioConfig, dir: string) {
  if (!config.name?.trim() || !!config.url === !!config.entry)
    throw Error('Expected a Studio name and exactly one page URL or browser entry')
  integer(config.width, 'width', 1, 16384)
  integer(config.height, 'height', 1, 16384)
  integer(config.fps, 'fps', 1, 240)
  const liveUrl = config.url ? loopback(config.url) : undefined
  const sources = [...new Set(config.sources)]
  const media = waveforms()
  const clients = new Set<ServerResponse>()
  const watched = new Set<string>()
  let revision = config.revision ?? ''
  let timer: NodeJS.Timeout | undefined
  let compiled: Promise<{ js: Uint8Array; css?: Uint8Array }> | undefined
  let closed = false
  const reload = () => {
    clearTimeout(timer)
    compiled = undefined
    if (!closed)
      timer = setTimeout(() => {
        for (const res of clients) res.write('data: reload\n\n')
      }, 160)
  }
  function watch(dependencies: string[]) {
    if (closed) return
    // Poll by filename so atomic saves and replaced imports remain observable.
    const files = new Set(
      [
        ...(config.watch ?? []),
        ...(config.entry ? [config.entry] : []),
        ...dependencies.filter((file) => !file.split(/[\\/]/).includes('node_modules')),
      ].map((file) => resolve(dir, file))
    )
    for (const path of watched)
      if (!files.has(path)) {
        unwatchFile(path, reload)
        watched.delete(path)
      }
    for (const path of files)
      if (!watched.has(path)) {
        watchFile(path, { interval: 300, persistent: false }, reload)
        watched.add(path)
      }
  }
  async function bundle() {
    const result = await build({
      absWorkingDir: dir,
      entryPoints: [config.entry!],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      platform: 'browser',
      metafile: true,
      logLevel: 'silent',
      outdir: dir,
      write: false,
      legalComments: 'inline',
      charset: 'utf8',
      loader: {
        '.png': 'dataurl',
        '.jpg': 'dataurl',
        '.svg': 'dataurl',
        '.woff2': 'dataurl',
        '.webp': 'dataurl',
      },
    })
    watch(Object.keys(result.metafile.inputs))
    const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.contents
    if (!js) throw Error('The Studio entry must export a browser script')
    return { js, css: result.outputFiles.find((file) => file.path.endsWith('.css'))?.contents }
  }
  watch([])
  return {
    liveUrl,
    sources,
    media,
    get revision() {
      return config.getRevision?.() ?? revision
    },
    get audio() {
      return config.getAudio?.() ?? config.audio ?? []
    },
    get editable() {
      return !!config.save
    },
    async compile() {
      if (!config.entry) throw Error('No browser entry')
      return (compiled ??= bundle().catch((error) => {
        compiled = undefined
        throw error
      }))
    },
    async save(edits: StudioEdits, expected: string) {
      if (!config.save) throw Error('This project is read-only')
      revision = await config.save(edits, expected)
      reload()
      return revision
    },
    async open(source: string) {
      if (!sources.includes(source)) throw Error('Unknown project source')
      await openSource(projectFile(dir, source))
    },
    subscribe(res: ServerResponse) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
      res.write(': watching\n\n')
      clients.add(res)
      res.once('close', () => clients.delete(res))
    },
    close() {
      closed = true
      clearTimeout(timer)
      for (const path of watched) unwatchFile(path, reload)
      for (const res of clients) res.end()
      media.close()
    },
  }
}
