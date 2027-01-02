# Web Film

Web Film is a local production framework for deterministic films. Author a scene once, place it on a timeline, inspect individual frames and reuse the checked H.264 blocks in a longer edit. A browser project can keep its existing HTML, SVG, Canvas, CSS and director. A native Canvas project can render without installing a browser.

[Agent workflow](skills/web-film/SKILL.md) · [Original clock example](examples/clock) · [Runtime](src/runtime.ts) · [Story adapter](src/story.ts)

## Try a local build

Use Node.js 22.14 or newer, npm, FFmpeg and ffprobe on PATH. Run only trusted local configurations, pages and scripts. They execute with the privileges of your user. Browser projects use [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4) 0.2.12. Setup checks the capture platform and can download Electron on first use.

```sh
npm ci
npm run build
npm run setup
node dist/cli.js schema --json
node dist/cli.js status -c examples/clock/web-film.config.mjs --quality preview --json
node dist/cli.js verify -c examples/clock/web-film.config.mjs --quality preview --json
node dist/cli.js frames -c examples/clock/web-film.config.mjs --quality preview --frames 0,179,180,269 --json
```

The example contains 270 frames at 30 fps. Three 60-frame blocks show a single pose. A cold optimized capture encodes 150 frames. Verification adds 270 freshly sampled frames. An unchanged incremental export on the same profile encodes zero frames. A PNG request can decode the relevant block without starting the browser.

## Start an independent project

Check the candidate version with `npm view @finisveld/web-film@next version`. Use a reviewed exact version and commit the lockfile. Stable releases use `latest`.

```sh
npx @finisveld/web-film@0.3.0-rc.1 init first-light
cd first-light
npm install
npm run --silent film -- status --json
npm run --silent film -- verify title --quality preview --json
```

The starter pins the CLI's own version. It creates a scene, configuration, scripts and agent instructions in a new directory. To use a local build, run `npm pack` and pass its path to `node dist/cli.js init ../first-light --package <archive.tgz>`. The local mode copies the archive under its SHA-256 digest.

For an existing project use `npm install -D -E @finisveld/web-film@0.3.0-rc.1` and add `seek2mp4@0.2.12` only for browser capture. Native projects declare their own surface library. Install the same version of the CLI and SDK in the project. See the [release workflow](https://github.com/finisveld/web-film/blob/main/RELEASING.md) for publishing and recovery.

## Author scenes

The `@finisveld/web-film/runtime` export uses no Node APIs. Use it for timeline math, the reversible player and reader integrations. The main package exposes the compiler, planning, session and finishing APIs. Browser and native adapters have separate `/browser` and `/canvas` exports.

```js
// web-film.config.mjs
import { fileURLToPath } from 'node:url'
import { clip, compileProject, defineScene } from '@finisveld/web-film'

const title = defineScene({
  id: 'title',
  entry: 'scenes/title.mjs',
  duration: 6,
  data: { caption: 'First light' },
  stills: [{ start: 0, end: 4 }]
})

export default function edition({ quality = 'master' } = {}) {
  const width = quality === 'preview' ? 1280 : 3840
  return compileProject({
    name: 'First light',
    width, height: width * 9 / 16, fps: 30,
    clips: [clip(title), clip(title, { id: 'return', trim: 4, rate: 2 })]
  }, fileURLToPath(new URL('.', import.meta.url)))
}
```

```js
// scenes/title.mjs
export function draw({ canvas, width, height, data, time }) {
  const c = canvas.getContext('2d')
  c.fillStyle = '#091e2c'
  c.fillRect(0, 0, width, height)
  c.font = 'bold ' + width / 14 + 'px Georgia'
  c.fillStyle = '#fff4df'
  c.fillText(data.caption, width / 10, height / 2)
  c.fillRect(width / 10, height * 0.6, width * (0.2 + Math.max(0, time - 4) / 4), 3)
}
```

- Use seconds or exact `{ticks, rate}` values. The output sample at frame n occurs at n / fps. A cut uses the first sample at or after its time. Adjacent half-open ranges share this boundary. A cut at 16.61 seconds begins at frame 499 at 30 fps, with a source offset of 7/300 seconds. A trim or speed change also transforms this offset.
- For expensive setup, export `mount({canvas, width, height, fps, data})`. Return an instance with `sample(at)`, optional `ready()` and optional `dispose()`. Each can be asynchronous. Samples include `localFrame`, exact `localTime`, source seconds as `time`, `progress`, `duration` and `fps`. Drive animation from source seconds when trimming or retiming.
- Render each pose completely, including on a backward jump or repeated request. Resolve fonts and assets before drawing. Declare stationary intervals only when every pixel is invariant. Keep independent scene data serializable and free of global playback position.
- The compiler bundles each entry separately with esbuild and tracks transitive imports before bundling. Put shared files in project `inputs`, scene-specific files in scene `inputs`, and both endpoints in a transition's `dependsOn`. Declare dynamic loads, measured geometry, fonts, external assets and seeds explicitly. Use a broader shared input when the affected region is uncertain.
- A native project sets `backend: 'canvas'` and supplies an `entry` module exporting `createSurface({width, height, fps})`. It returns a surface with `data()` exposing packed RGBA bytes and an optional `dispose()`. Native packages stay external to the scene bundle. Pin them and keep the lockfile in the project. FFmpeg reads the surface with backpressure, writes closed GOPs without B frames and signals limited-range BT.709.

## Native rendering

Canvas can capture an entire cold selection in one FFmpeg process. Independent IDRs follow the actual cuts, including short tails. The renderer validates the MP4 sample table and block boundaries before indexing cache objects. A single batch covering the exact ordered picture becomes the candidate directly. Partial hits and repeated blocks use stream copy. Use `--batch-size` to trade startup overhead for smaller checkpoints. Defaults are 64 native blocks or 32 browser blocks.

The native default is one worker. Compare `--workers 1`, `--workers 4` and `--workers 6` on CPU-bound shots with a fresh cache for each run. Lock a measured project default with `encoding: { qp: 16, workers: 4 }`. CLI and SDK overrides take precedence. The allowed range is 1–8. Each worker owns a separate surface, player and module state. Writes are ordered with bounded backpressure. Workers recycle transfer buffers only after the encoder has accepted the complete write. Each in-flight 4K RGBA buffer takes about 32 MiB in addition to the worker's canvas and assets. Worker scheduling leaves native picture keys unchanged. Scene code must produce identical pixels independently of seek order and worker identity. Use plain JSON values for scene data.

Use `createLayerCache(maxBytes, dispose?)` from `@finisveld/web-film/runtime` inside a scene mount. Call `layers.get(key, width * height * 4, drawLayer)` to lazily build a reusable background. Include dimensions, text, styles and every varying visual input in the key. The cache evicts least recently used layers. Call `layers.clear()` in the scene's dispose method. A layer must fit within the budget.

For standard npm v3 locks, native rendering tracks emitted package imports, their installed dependency trees, native binaries and relevant lock records. A development-only lock edit preserves reusable blocks when you recompile. An edit during a job still invalidates that job. Nonstandard layouts and multiple package managers retain full-lock invalidation. Declare any linked sources, runtime-loaded resources and local packages in `inputs`. Use immutable installs.

Machine-readable renders report `strategy` and `runs`. Master reports separate `finishTimings`. Worker paint times overlap and sum across workers. Compare end-to-end elapsed time separately from cold capture, cached reassembly and a verified receipt hit. Receipt hits return no runs and zero encoded frames.

## Use an existing reader

A plain configuration can describe a complete offline HTML file. Declare all external resources. Omit `inputs` to disable persistent caching for an unbounded page.

```js
export default {
  entry: 'reader.html',
  adapter: 'capture.js',
  inputs: ['fonts/reader.woff2'],
  query: 'studio',
  width: 3840, height: 2160,
  viewport: { width: 1280, height: 720, scale: 'transform' },
  fps: 30, frameCount: 240,
  shots: [{ id: 'opening', start: 0, end: 240 }],
  holds: [{ start: 0, end: 180 }]
}
```

```js
// capture.js
window.webFilmAdapter = async (page, { fps }) => {
  await page.ready
  return {
    async seekFrame(frame, { jump }) {
      await page.showPose(frame * 1000 / fps, { jump })
    }
  }
}
```

A page can also expose `window.film.seekFrame(frame)` or `window.seek(seconds)` directly. The adapter receives the reader's window, data, layout size, density and output clock. The default zoom scales the layout's pixel density. Transform scaling keeps the child at DPR 1 for sensitive layouts.

Use `defineStory` from `@finisveld/web-film/story` for a measured edition. Keep the complete portable page as reference. The optional `readerRegions` helper isolates bounded text nodes, vector coordinates and embedded image bytes. Only use it after proving the region's influence stops at its own shot and immediate neighbors. The rest of the page and measured layout stay shared. The compiler checks the original source digest before using any range. Include unrelated global effects in shared dependencies. A custom revision always adds to file evidence.

Use `spliceStory(edited, original, firstBodyShot)` for a new opening with a byte-compatible body. Both configurations must use the same output geometry, clock and identical suffix shot ranges and holds after translation. Ordinary rendering actually samples the original body. A dense comparison samples the edited reader across the join. Run `checkPartitions(film)` to ensure independently reviewed chapters populate the exact master grid.

## Live Studio

Run `web-film dev` and open the private URL it prints. Use `web-film dev opening --from 12` for a local frame offset within a scene. The CLI loads a named `studio` export before the capture factory. A live project paints inside the browser and reports its actual sequence on connection. Playback and scrubbing do not run an encoder or request pixels from the server. The default export remains the capture recipe. Use `dev --capture` for that path, which also supports legacy native projects using the server frame bridge.

### Rehearsal and editing

Studio opens read-only. Select **Unlock** beside the project name and confirm **Unlock editing** in the dialog. Cancel or Escape keeps editing locked. Each tab starts locked, including after a reload. Projects with no editable scenes show **Read only**.

**Unsaved** indicates a draft. Select **Lock** to protect it without saving. You can unlock again to continue. If a live source reload interrupts a draft, Studio shows the saved timeline until you confirm again. **Save** writes through the project callback and locks editing again. Playback, navigation, session markers and preview ranges remain available while locked.

- Search by chapter, scene label or ID. Click a chapter to jump, double-click to frame its range. A scene can cross a chapter boundary. Choose the arrow to see overlapping scenes.
- Click the ruler, drag across tracks, or enter seconds or `mm:ss.sss` in the monitor clock. Wheel zoom follows the pointer. Shift-wheel pans. Alt bypasses snapping while scrubbing. Click a track name to fold it. Drag the horizontal divider to resize the timeline.
- Space plays or pauses. J/K/L shuttle in reverse, stop or move forward. Left/right step one output frame. Up/down visit scene boundaries, with Shift for chapters. Plus and minus zoom, backslash fits the sequence. The backtick expands the monitor.
- I and O mark an interval with an exclusive end. Toggle Loop to rehearse it. M toggles a session marker. Copy Link returns to the playhead while this server runs. Keep session URLs private.
- The inspector shows seconds to millisecond precision. Edit a hold or outgoing travel, or drag a scene or camera block's right edge. The next scenes shift. The diamond adds or removes a local property key. Choose linear, smooth or hold interpolation on a key. A project can lock authored scenes or validate edits. Ctrl+Z and Ctrl+Y undo and redo drafts. Ctrl+S writes through the project's save callback, then reloads the saved baseline. Only allowlisted source links open in VS Code.
- A forward-playing local mix drives picture time. Reverse playback is silent. Studio streams audio with byte ranges and displays 20 ms peaks. Changing durations suspends the previous mix. After saving, the project decides which synchronized tracks are valid.
- With a capture recipe, choose Render after setting both marks and saving edits. It writes a silent preview under `.web-film/reviews/` and reports its unique path. Use the existing proof, verify and master commands for exact comparisons and finishing.

### Connect an existing web page or component

Use the [3D Web Component example](https://github.com/finisveld/web-film/tree/main/examples/studio) in a source checkout with `npm run build` and `node dist/cli.js dev -c examples/studio/web-film.config.mjs`. Run `npm run test:studio` with Chrome or `BROWSER_PATH` for a disposable edit, save and reload check. The workstation bundles React, Lucide and shadcn/ui controls adapted to its stylesheet. Projects use the independent browser runtime.

```js
// web-film.config.mjs
export function studio() {
  return {
    name: 'Motion study', width: 1280, height: 720, fps: 30,
    entry: 'live.mjs', sources: ['live.mjs']
  }
}
```

```js
// live.mjs
import { createComponentStudio } from '@finisveld/web-film/studio'

window.filmStudio = createComponentStudio([{
  id: 'title', label: 'Title', chapter: 'Opening', source: 'live.mjs',
  hold: 3000,
  parameters: { angle: { min: -180, max: 180, value: 0,
    keys: [{ ms: 0, value: -12, ease: 'smooth' }, { ms: 2400, value: 12 }] } },
  mount() {
    const title = document.createElement('h1')
    title.textContent = 'Motion study'
    title.style.cssText = 'text-align:center;color:orange;font:96px serif'
    document.body.append(title)
    return {
      seek({ parameters }) { title.style.transform = 'rotate(' + parameters.angle + 'deg)' },
      dispose() { title.remove() }
    }
  }
}])
```

A component owns its mount, resources and disposal. Sample absolute or local milliseconds, progress and properties on every seek. Use a framework root, DOM, Canvas or 3D renderer. Do not start a second animation clock. Browser entries bundle with esbuild and reload on imported source changes. Additional inputs can go in `watch`. Restart the CLI to change the configuration itself.

For an existing development server, return its loopback `url` instead of `entry` and provide `close` for any server you start. Call `connectStudio(runtime)` from `@finisveld/web-film/studio` inside the development page after layout is ready. The validated parent exchanges time and metadata through a MessageChannel. Keep this bridge out of public pages. Implement `timeline()` and `seek(ms)`. Return duration, ordered chapters and scenes with unique IDs, labels and start milliseconds (`ms`), plus per-scene `hold` and `travel`. Optional tracks carry labels and items with `ms`, `label` and optional `end`. Use `subscribe` for manual navigation only. Keep scroll events triggered by a seek out of that subscription.

The SDK accepts the same configuration in `serveStudio(config,{dir})`. Implement `edit(edits)` to preview all differences from the loaded state, including an empty object to restore it. Provide `getRevision()` and `save(edits,expectedRevision)` for persistence. Validate the entire draft, compare the disk revision, write atomically and return the new revision. A conflicting reload offers draft recovery. Supply synchronized local audio as `{file,label}` entries via `audio` or `getAudio()`. The CLI can call `beforeRender(signal)` to prepare fresh capture inputs.

In the outer window, `webFilm.getTimeline()`, `inspect(id)`, `seek(ms)`, `seekFrame(n)`, `play(rate)`, `pause()`, `subscribe(fn)`, `range(inMs,outMs,loop)`, `edit(edits)`, `save()` and `render()` expose the same operations for automation. Wait for `window.webFilm` before use. Check `webFilm.editing` for the current tab. While locked, `edit()` and `save()` resolve to `false`. Use the same Unlock button and confirmation dialog to enable them. Saving reloads the browser. Get the new handle after the page reconnects.

## Operations for agents and people

Use the same variant, quality, raster mode, encoder, worker count, block length and profile throughout a comparison. Paths in a config resolve against the config directory. CLI output paths resolve against the current directory. The trusted default config is `web-film.config.mjs` and may export a film or a factory accepting `{variant, quality}`. The CLI also accepts a JSON configuration.

| Command | Result |
| --- | --- |
| `web-film schema --json` | Operation summary, range rules and the batch JSON Schema |
| `web-film status --json` | Compact changes, missing work and estimated capture time |
| `web-film warm --changed --limit 1 --json` | Precompute one changed shot, leaving the proof queue intact |
| `web-film plan --changes --json` | Shot ranges, causes, per-block decisions and action keys |
| `web-film cache explain title --json` | Input evidence for a particular shot |
| `web-film frame title --frame 12 -o .web-film/frame.png` | Exact frame PNG |
| `web-film frames title --frames 0,12,29 --json` | Several poses in one session, with absolute and local indexes |
| `web-film proof title --handles 15 --json` | A review MP4, three sampled frames and a JSON receipt |
| `web-film proof --changed --limit 2 --json` | Process changed shots in timeline order, with a list of remaining shots |
| `web-film render title --from 0 --to 60 --json` | Exactly 60 output frames |
| `web-film verify title --json` | Fresh reference and decoded comparison of every frame |
| `web-film batch --jobs jobs.json --json` | Sequential jobs in a shared session |
| `web-film master --variant en -o .web-film/candidate.mp4` | A validated local delivery file |
| `web-film dev title --from 12` | Live Studio focused on a scene |

Ranges use zero-based integer frames and an exclusive end. With a shot, offsets are local to that placement. Reports use absolute frames. Handles add samples outside the requested range. Exact shot previews share the master's partition. Arbitrary partial edges require separate independent encodes. A complete hold can reuse its first compatible block, including when a later request begins partway through that hold.

Use `--quality preview` for layout iteration and `--quality master` for reusable final pixels. The default is master except for `dev`. A project decides each profile's dimensions. Use `--raster cpu` for stable text in the CLI. Set `SEEK2MP4_GPU_RASTER=0` before SDK browser jobs to match it. Keep a custom `--profile` for external environments such as color management or separately managed fonts. Set an explicit encoder for reproducible runs. See `web-film --help` for switches.

The estimated capture time uses the median observed time per encoded frame for the last 30 matching batches. Confidence describes the available sample count. The estimate excludes setup, assembly, disk transfer and validation. Plan lookups check metadata and file size. A render checks the actual bytes. The JSON status returns counts and up to twelve entries per list by default. Increase `--limit` or select one shot. When present, `lastDecoded` identifies a past exact comparison for this revision and range. Use `verify` for a fresh comparison.

Use `warm <shot>` to prepare complete blocks on demand. Warming skips assembly, writes no public file and leaves the change baseline intact. A bounded `warm --changed` selects changed shots with missing blocks. Stop with Ctrl+C and repeat to resume. Use `--batch-size` to bound the work in progress. Automatic encoder selection probes NVENC for the requested geometry and falls back to x264. The detected encoder enters the cache profile. Set `encoding: {qp: 16}` in a film to override the project quantizer for every command.

A proof includes before and difference contact sheets after a comparable earlier proof with the same shot, duration, range, handles and dimensions. A change baseline advances for the shots covered by a completed job. Pin a manifest before collecting important comparison evidence. Inspect motion boundaries in the review clip. Studio runs trusted local project code, limits file routes to declared resources and stops on Ctrl+C. Use proof images and JSON receipts for automated review.

### SDK and batch files

```json
[
  { "shot": "title", "output": ".web-film/title.mp4", "check": true },
  { "from": 22, "to": 23, "output": ".web-film/pose.png" }
]
```

```js
import { analyze, openSession } from '@finisveld/web-film'
import edition from './web-film.config.mjs'

const film = await edition({ quality: 'master' })
const options = { quality: 'master', encoder: 'x264', batchSize: 16 }
console.log(analyze(film, { shot: 'title' }, options).newFrames)
const session = openSession(film, options)
try {
  const result = await session.render({
    shot: 'title', output: '.web-film/title.mp4', check: true,
    onCheckpoint: progress => console.error(progress)
  })
  if (!result.comparison?.exact) throw Error('Review the reference and first difference')
} finally {
  await session.close()
}
```

Pass an AbortSignal to a render job to cancel it. A session accepts one active job. Wait for the job to settle before calling `close()`. Concurrent callers wait for the same cleanup and receive the same outcome. The SDK also exposes `render`, `frames`, `warm`, `proof`, `master`, `serveStudio`, `manageCache`, `inspect` and `compare`.

## Cache and recovery

The default store is `~/.cache/web-film`. Set `WEB_FILM_CACHE`, pass `--cache <directory>` or save machine settings in `~/.config/web-film/config.json`. Use a trusted local disk outside Git. Cache objects can contain private pictures and manifests can identify local paths. There is no network sync. Old project-local block files are left untouched.

```sh
web-film cache configure --cache /path/to/local/store --max-gib 128 --target-gib 96 --min-free-gib 10
web-film cache stats --json
web-film cache verify --json
web-film cache pin <manifest-digest>
web-film cache prune --target-gib 96 --dry-run
web-film cache prune --target-gib 96 --apply
web-film cache unpin <manifest-digest>
web-film cache recover <manifest-digest>
```

- Incremental caching is automatic for declared inputs. `--no-cache` disables persistence. `--dense` also disables hold and duplicate reuse. The project directory partitions undeclared namespaces. Use a shared namespace only for proven relocatable inputs. Keep absolute-path dependencies conservative.
- SQLite maps input actions to immutable, checksummed H.264 objects. The picture identity includes visual sources, clock and sample phase, backend, raster profile, system font inventory, browser worker settings, FFmpeg, host and available driver identity. An edit to the placement of an isolated source can reuse identical local samples. A transition must declare both visible endpoints.
- Segments start with an independent IDR. Check the AVC parameter sets, presentation order, sample count, geometry and timestamps before copying payloads and rebuilding sample tables. A bad block is a miss. Incompatible bitstreams use a continuous dense fallback. `verify` fails on a decoded mismatch and keeps the reference candidate. Suspect actions are quarantined. Diagnose the original change, fix it and verify with a new input revision or profile.
- Every batch is checked against the frozen inputs before indexing. The default checkpoint size is 32 blocks. Change `--batch-size` without changing the two-second block grid. Jobs share completed objects and claim pending work. Death of an owning process releases its claims on the next sweep. Resume with the same command. Reuse a mounted browser page across batches of the same stride. Use `--reload-page` when investigating state leaks.
- Manifests contain the ordered block references, edition and worker evidence, frame ranges, source timing and verification level. A manifest can recover intact objects after index loss. Keep the final verified file outside the cache. Pinning protects existing objects during least-recently-used cleanup. Verification and pruning are read-only by default. Use `--apply` to remove damaged or unneeded objects. Cache limits count object bytes. Allow additional space for staging, receipts and delivered files.

## Finishing

The optional `finish` recipe accepts a local `audio` track, `subtitles`, FFmetadata in `metadata`, expected `chapters` and a three-letter `language`. Use `prepare` and `verify` for project-specific Node scripts. Each is an argument array beginning with the script path. Declare their file dependencies in `finish.inputs`. Arguments support `{work}`, `{picture}` and `{master}` in the appropriate stage. The hooks run in the project directory. Keep them local and deterministic.

```js
const finish = {
  audio: '{work}/mix.wav',
  metadata: '{work}/chapters.txt',
  subtitles: 'tracks/dialogue.srt',
  language: 'eng',
  chapters: 3,
  inputs: ['tracks/voice.wav', 'edit/chapters.json'],
  prepare: ['scripts/mix.mjs', '{work}'],
  verify: ['scripts/check.mjs', '{master}']
}
```

Video is copied into the delivery container. Audio is encoded as 48 kHz AAC and soft captions as mov_text. Stream, duration and chapter checks run before replacement. A matching receipt and identical output digest can satisfy an unchanged request. Editing sound or soft captions reuses picture. Text burned into the image belongs to visual inputs. Story projects with an established narration workflow can request a silent picture from the SDK and keep their existing mix, metadata, subtitle and screening checks.

## Audio timeline

A project can keep `finish.audio` or supply `finish.timeline` for an editable mix. Each occurrence has its own ID, trim, gain, fades, bus and optional group. Two cues can reference the same source file. Change one cue's source or take to replace only that performance. Keep candidate recordings local until reviewed. Preparation, mixing and mastering never call a generator.

```js
import { sound, duck } from '@finisveld/web-film'

const timeline = {
  buses: [
    { id: 'music', level: duck({ at: 2, duration: 0.2, gain: -8 }) },
    { id: 'sfx', gain: -3 },
  ],
  cues: [
    sound({ id: 'bed', bus: 'music', source: 'bed.wav', at: 0, duration: 6 }),
    sound({ id: 'page', bus: 'sfx', source: 'turn.wav', at: 1, duration: 0.4 }),
    sound({
      id: 'reveal', bus: 'sfx', group: 'ending', at: 2, duration: 0.5,
      source: 'turn.wav', takes: { quiet: 'soft.wav' }, fadeOut: 0.12,
    }),
  ],
}
// Set finish: { timeline } in the six-second project.
```

```sh
web-film audio list -o .web-film/before.json
web-film audio inspect reveal
web-film audio solo reveal
web-film audio mute sfx
web-film audio proof ending --handles 30
web-film audio ab reveal --handles 30 --take reveal=quiet
web-film audio diff --against .web-film/before.json --take reveal=quiet
web-film audio mix --mute page -o .web-film/alternate.wav
```

Use repeated `--solo`, `--mute` and `--take cue=name` overrides for auditions. Solo selects a union. Mutes win. Selectors match cue IDs, buses or groups. Omit the proof target to use `--shot` and picture frame offsets instead. A targeted proof includes other audible tracks. A/B embeds one silent picture and two local WAVs in an offline HTML file. Use A, B and Space. Select up to 120 seconds and 200 MiB of picture. Compare by ear at both joins. To adopt a take set the cue's `take` field in the project. Diff without `--against` compares overrides to the current config. Its conservative ranges use 48 kHz sample frames.

The SDK exports `compileAudio`, `inspectAudio`, `mixAudio`, `proofAudio` and `diffAudio`. All cue times are seconds, rounded at both boundaries to 48 kHz. Fades use squared sine ramps. Gain and outputGain are dB. Pan ranges from −1 to 1. Level envelopes contain [seconds, linear multiplier] pairs on local cue time or absolute bus and master time. Positive drive enables tanh before output gain. An optional cue `process` reads `inputDuration` from `trim`, applies reverse, channel swap, highpass and tempo steps or Rubber Band stretch before taking the requested duration. Provide enough source for the processed cue. Use a local FFmpeg with the selected filters.

The mixer caches processed clips and verified one-second PCM blocks under `.web-film/audio-cache` or the requested cache directory. A moved cue reuses its processed clip. `--no-cache` bypasses reads and writes. Delete the dedicated audio-cache directory between jobs to reclaim space. The general mixer keeps decoded assets and output in memory and writes 16-bit stereo WAV. For long programs use `premix('mix.wav', seconds)` with a 48 kHz stereo PCM WAV. A full matching mix passes through byte for byte. A range reads the selected samples. The input must agree within one video frame. A fractional last frame is padded or trimmed. Use `withAudio(film, prepared => mixAudio(prepared, job, options), options)` with generated `{work}` sources. CLI auditions run the preparation hook automatically. CLI config factories receive `audio: true` for audio commands only.

For narration, feed aligned mono speech and interleaved stereo backing as Float32Array blocks to `mixDialogue(music, voice, options)`. Both use 48 kHz. Pass an absolute sample `start`, optional musicGain and voiceGain in dB, and a linear `musicLevel` function. `dialogueDuck(takes, options)` builds a seekable function from sample intervals, lead, tail, mergeGap, attack, release and a fractional reduction depth. A stereo-linked limiter accepts threshold and knee in linear units. Alternatively use normalizePeak once on a complete program. The result includes float PCM, peak, limited frames and applied scale. Keep the project's voice scheduling, subtitle checks and final encoder.

## Development

Run `npm test`, `npm run format:check` and `npm run test:render`. Set `WEB_FILM_TEST_ENCODER=x264` or `nvenc` to select an encoder. Run `npm run bench` for three cold and three cached captures per block size. Pass a config, shot, variant, quality, encoder, worker count or batch size through the script arguments. Report setup, capture, cache, mux and validation costs separately. Setup is included in capture. Memory reports describe the Node controller only. Use the operating system for worker and graphics memory.

The initial output profile uses H.264, 8-bit 4:2:0, even dimensions and integer fps. Verify each selected backend and operating system before delivery. Always inspect real frames at hold boundaries and joins. Keep production assets and generated media out of the package.

## License

[MIT](LICENSE) covers the original framework and example. [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4/blob/main/LICENSE) is a separately installed Apache-2.0 dependency. FFmpeg, Electron, esbuild and their components retain their own licenses. Use authorized production inputs.
