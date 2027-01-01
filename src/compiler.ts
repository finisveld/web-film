import { existsSync, readFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { digest, fileDigest } from './cache.js'
import { defineTimeline, type Placement } from './runtime.js'
import { validate, type Film } from './plan.js'
import { narrowNativeInputs } from './native-inputs.js'

export type Project = Omit<Film, 'entry' | 'frameCount' | 'shots' | 'holds' | 'fps'> & {
  entry?: string
  fps?: number
  clips: Placement[]
}
function save(dir: string, bytes: Uint8Array, ext: string) {
  const key = digest(Buffer.from(bytes))
  const file = join(dir, '.web-film', 'compiled', key + ext)
  if (!existsSync(file) || digest(readFileSync(file)) !== key) {
    mkdirSync(join(dir, '.web-film', 'compiled'), { recursive: true })
    const tmp = file + '.' + randomUUID()
    try {
      writeFileSync(tmp, bytes, { flag: 'wx' })
      renameSync(tmp, file)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  return relative(dir, file)
}

/** Compile one entry at a time so an unrelated scene never enters the same bundle. */
export function compileProject(project: Project, root = process.cwd()): Film {
  const dir = resolve(root)
  const { clips, fps = 30, entry, inputs = [], ...options } = project
  const timeline = defineTimeline(clips, fps)
  const native = project.backend === 'canvas'
  if (native && !entry) throw Error('Canvas projects need a createSurface entry')
  if (!native && project.adapter) throw Error('A scene player supplies its own browser adapter')
  const bundles = new Map<string, { entry: string; inputs: string[]; external: string[] }>()
  const nativeImports = new Set<string>()
  function compile(source: string, globalName = 'WebFilmScene') {
    const cached = bundles.get(source)
    if (cached) return cached
    const output = buildSync({
      absWorkingDir: dir,
      entryPoints: [resolve(dir, source)],
      bundle: true,
      write: false,
      target: 'es2022',
      platform: native ? 'node' : 'browser',
      metafile: true,
      logLevel: 'silent',
      logOverride: { 'unsupported-dynamic-import': 'warning', 'unsupported-require-call': 'warning' },
      format: native ? 'esm' : 'iife',
      globalName: native ? undefined : globalName,
      packages: native ? 'external' : undefined,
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
    const dynamic = output.warnings.find(
      (w) => w.id === 'unsupported-dynamic-import' || w.id === 'unsupported-require-call'
    )
    if (dynamic)
      throw Error(
        'Unresolved scene dependency in ' +
          source +
          '. Use a static module path or a declared project adapter.'
      )
    if (!native && Object.values(output.metafile!.outputs).some((out) => out.imports.some((i) => i.external)))
      throw Error('A browser scene requires local, bundled dependencies')
    if (output.outputFiles.length !== 1) throw Error('Use one self-contained JS module per scene')
    const paths = Object.keys(output.metafile!.inputs)
    const external = native
      ? Object.values(output.metafile!.outputs).flatMap((out) =>
          out.imports.filter((item) => item.external).map((item) => item.path)
        )
      : []
    const result = {
      entry: save(dir, output.outputFiles[0]!.contents, native ? '.mjs' : '.js'),
      inputs: paths,
      external,
    }
    bundles.set(source, result)
    return result
  }
  function rememberNative(result: { external: string[] }) {
    if (native) for (const specifier of result.external) nativeImports.add(specifier)
  }
  const shared = [...inputs]
  // Native packages run from the consumer. Pin the selected implementation and its native bindings.
  const locks = native
    ? ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock'].filter((p) => existsSync(join(dir, p)))
    : []
  if (native && !locks.length && !inputs.length)
    throw Error('Declare native package inputs or supply a lockfile')
  let host = entry
  let player: string | undefined
  if (native) {
    const mod = compile(entry!)
    rememberNative(mod)
    host = mod.entry
    shared.push(...mod.inputs)
  } else {
    host ??= save(
      dir,
      Buffer.from(
        '<!doctype html><meta charset="utf-8"><style>*{margin:0}canvas{display:block}</style><canvas id="stage"></canvas>'
      ),
      '.html'
    )
    player = compile(fileURLToPath(new URL('./runtime.js', import.meta.url)), 'WebFilmRuntime').entry
    shared.push(player)
  }
  for (const shot of timeline.shots) {
    const mod = compile(shot.source.entry)
    rememberNative(mod)
    shot.source.entry = mod.entry
    const deps = [...shot.inputs, ...mod.inputs]
    for (const input of shot.inputs) {
      if (/\.[cm]?[jt]sx?$/.test(input)) {
        const dependency = compile(input)
        rememberNative(dependency)
        deps.push(...dependency.inputs)
      }
    }
    shot.inputs = [...new Set(deps)]
  }
  let nativeLockInputs: string[] = []
  if (native) {
    const narrowed =
      locks.length === 1 && locks[0] === 'package-lock.json'
        ? narrowNativeInputs(dir, [...nativeImports])
        : undefined
    if (narrowed) {
      nativeLockInputs = [...narrowed.files]
      if (narrowed.lock) nativeLockInputs.push(save(dir, Buffer.from(narrowed.lock), '.json'))
    } else {
      nativeLockInputs = [...locks]
    }
  }
  const filmInputs = native ? [...inputs, ...nativeLockInputs, ...shared.slice(inputs.length)] : shared
  const film: Film = { ...options, ...timeline, entry: host!, player, inputs: [...new Set(filmInputs)] }
  // The complete lock remains a freshness guard for an already compiled project.
  if (native && locks.length) film.guards = locks
  const graph = new Set([
    ...locks,
    ...film.inputs!,
    film.entry,
    ...timeline.shots.flatMap((s) => [s.source.entry, ...s.inputs]),
  ])
  film.compiled = Object.fromEntries(Array.from(graph, (key) => [key, fileDigest(resolve(dir, key))]))
  validate(film)
  return film
}
