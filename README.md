# Web Film

Turn a seekable web page into a silent H.264 MP4, render a single pose to PNG, or rebuild selected shots. The same page supplies every pose. You can keep using HTML, SVG, Canvas, CSS and your existing animation library.

Web Film plans absolute frame numbers, caches encoded segments and checks the finished picture. [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4) handles the browser and encoder. An unchanged block can be assembled without starting Chromium.

## Try it locally

Use Node.js 24 or 26, npm and FFmpeg with ffprobe on PATH. The package supports Node.js 22.12 and newer. Run only trusted local pages and configuration modules. The renderer executes page code. Configuration modules run with the privileges of your Node process.

```sh
git clone https://github.com/finisveld/web-film.git
cd web-film
npm ci
npm run build
npm run setup
node dist/cli.js plan -c examples/clock/web-film.config.mjs
node dist/cli.js frame tick --at 0.75 --quality preview -c examples/clock/web-film.config.mjs
node dist/cli.js verify --quality preview --incremental -c examples/clock/web-film.config.mjs
node dist/cli.js render --quality preview --incremental -c examples/clock/web-film.config.mjs
```

Setup downloads Electron on first use and checks the local encoder. The [clock example](examples/clock/index.html) has 270 frames. Three identical 60-frame blocks share one encoded segment. The first optimized render encodes 150 frames. Verification also renders all 270 as a reference. A second incremental render of the same selection can deliver all 270 with zero new encodes.

Run `npm link` in this checkout if you want the `web-film` executable available elsewhere. The checkout works without linking. No package registry release is required.

## Author a film

Put `web-film.config.mjs` next to your HTML. A JSON file also works with `--config path/to/film.json`. Entry, adapter and input paths resolve relative to the config. Explicit output paths resolve from the working directory.

```js
export default {
  entry: 'page.html',
  width: 1920, height: 1080, fps: 30, frameCount: 270,
  inputs: [],
  shots: [
    { id: 'wait', start: 0, end: 180 },
    { id: 'tick', start: 180, end: 270 }
  ],
  holds: [{ start: 0, end: 180 }]
}
```

In the page expose a function of the **absolute, zero-based frame**. Reconstruct all visible state, including after jumps and reverse seeks. Resolve the promise only when the next paint can capture the pose. Freeze independent animation clocks in recording mode.

```html
<div id="title">Midnight</div>
<script>
  const title = document.getElementById('title')
  window.film = {
    fps: 30,
    frameCount: 270,
    ready: document.fonts.ready,
    seekFrame(frame) {
      title.style.transform = 'translateX(' + Math.max(0, frame - 180) + 'px)'
    }
  }
</script>
```

- The example config can also [export a factory](examples/clock/web-film.config.mjs). Its argument is `{ quality, variant }`. Pick dimensions, language, edition and inputs there. The factory may be asynchronous.
- Shots and holds are optional. Use sorted, non-overlapping half-open intervals. At 30 fps, `[0, 180)` covers frames 0 through 179. Use integer frame counts. The SDK's `frameAt(ms, fps)` returns the first sample at or after a time.
- A hold is a promise about **every visible pixel**. Exclude typewriter effects, blinking cursors, active canvases, video, subtitles, fades and moving backgrounds. If unsure, omit the interval. A still camera alone is insufficient.
- For a fixed CSS layout, supply `viewport: { width: 1920, height: 1080 }` with an output of 3840 × 2160. The stage uses CSS zoom by default. Use `scale: 'transform'` in the viewport to preserve the page's original DPR. Allocate canvas buffers at output density in either case. The stage checks the logical viewport, capture rectangle and all four corners.
- A page with `window.seek(seconds)` and optional `window.ready` works directly. For an existing reader, set `adapter` to a local classic script defining `window.webFilmAdapter = async (page, context) => driver`. The page is the iframe's Window. Context includes `fps`, `frameCount`, `width`, `height`, `viewport`, `density` and JSON-compatible config `data`. The driver has the same interface as `window.film`. Its `seekFrame(frame, { jump, first })` can settle state on discontinuities. Set `query` for the reader's recording mode.
- Local resources must be accessible from a file URL. Keep the browser view independent of export dependencies. Mix audio, subtitles and chapters on the original presentation timeline in your finishing workflow.

## CLI

```sh
web-film plan --json
web-film frame tick --at 0.5 -o pose.png
web-film render --shot tick --handles 12 --quality preview -o shot.mp4
web-film render --from 30 --to 180 --workers 2 --encoder x264 -o excerpt.mp4
web-film render --incremental --quality master -o film.mp4
web-film verify --shot wait --json
web-film batch --jobs jobs.json --incremental
```

`--from` and `--to` are frame indices relative to the selected shot, or absolute for the whole film. `--at` is in seconds. `--handles` adds neighboring frames up to the film edges. PNGs are decoded from the encoded picture. Use the browser directly for source pixels before codec quantization.

`--quality master` is the default. Quality selects a profile for the config factory and the default hardware preset. A static config keeps the same resolution. The CLI defaults to two workers, 2 s segments and CPU rasterization for repeatable text. GPU composition and NVENC remain available. Use `--raster auto` or `--raster gpu` to test another rasterizer. Use `--segment-seconds` to amortize setup on heavy pages. Short segments give finer-grained cache hits and more keyframes. See `web-film --help` for all options.

`verify` compares the optimized output with a fresh dense render after decoding. It checks presentation and decode timestamps, dimensions, rate, frame count and pixel differences. It returns nonzero on a mismatch or incompatible reuse. On a pixel mismatch the output is the dense reference. `render --check` also falls back to the dense reference, reporting the fallback without failing the job. `--dense` bypasses declared holds and cache. Unchecked renders trust the declarations. Always review a real frame and the first motion after a hold. Two matching encodes can share a layout error.

Outputs are staged next to their destination and renamed after checks. Defaults go under `.web-film/`. Ignore this directory in version control. A new build can replace the selected output, so give approved deliverables separate paths.

### Incremental builds

Declare `inputs: []` only for a self-contained page. Otherwise list every shared image, script, font and stylesheet in `inputs`. The entry and adapter are always hashed. A shot can add its own `inputs` and `revision`. An edit to a shot input invalidates that shot and both adjacent shots to cover transitions. Put wider dependencies in shared inputs. Editing a single bundled HTML file invalidates the entire visual revision. This is intentional.

The cache partitions by capture settings, local runtime, page, adapter and declared inputs. Change `--profile` when external fonts, system graphics settings or other environmental dependencies change. Results depend on the renderer and machine. A cache hit requires the same absolute frame range and block boundaries. Damaged cache records are rebuilt. Each block starts with an independently decodable IDR. The assembler checks AVC parameter sets and restores sample timing through the upstream MP4 muxer. Mixed blocks and partial tails are rendered normally. Incompatible segment layouts fall back to a dense render.

### SDK and warm batches

An array of jobs like the following works as `jobs.json`. One session keeps the renderer process alive. Different frame maps or inputs can reload the page. Cached jobs require no browser startup.

```json
[
  {"shot":"wait","output":"intro.mp4"},
  {"shot":"tick","from":9,"to":10,"output":"pose.png"}
]
```

From the checkout root, save this as an ES module. A consumer of the packed library can import `@finisveld/web-film` instead.

```js
import { openSession } from './dist/index.js'
import config from './examples/clock/web-film.config.mjs'

process.env.SEEK2MP4_GPU_RASTER = '0'
const quality = 'preview'
const session = openSession(config({ quality }), { dir: 'examples/clock', quality })
try {
  await session.render({ shot: 'wait', output: 'intro.mp4', incremental: true })
  await session.render({ shot: 'tick', output: 'tick.mp4' })
} finally {
  await session.close()
}
```

The SDK respects the process raster setting. Await each job before the next. `render(film, job, options)` manages a single-use session. Use `plan(film, selection, segmentSeconds)` without launching a renderer. A job accepts an AbortSignal.

## Development

`npm test` builds TypeScript and checks scheduling, invalidation and damaged cache recovery. `npm run test:render` requires setup and exercises the real browser, cache assembly, changed drawings, false holds and fractional scaling. Set `WEB_FILM_TEST_ENCODER=x264` to test software encoding. Run `npm run format:check` and `npm pack --dry-run` before distribution.

The first supported media profile is silent H.264, 8-bit YUV 4:2:0, even dimensions and an integer frame rate. Rendering depends on the [upstream platform matrix](https://github.com/TongDucThanhNam/seek2mp4). Test each target environment before using it for delivery.

## License

[MIT](LICENSE) covers original Web Film code and the example. [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4/blob/main/LICENSE) is a separately installed Apache-2.0 dependency. Electron, FFmpeg and their components retain their own licenses. Bring your own authorized production assets.
