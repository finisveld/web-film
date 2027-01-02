# Paper cube

Run from the framework checkout after `npm ci`.

```sh
npm run build
node dist/cli.js dev -c examples/studio/web-film.config.mjs
```

Open the loopback URL. Seek to `00:01.234`, change **angle** to 170 and choose **smooth** on its diamond. Increase **Hold** to 4.2 seconds. The next chapter moves to 4.8 seconds. Undo and redo the changes or save them to [overrides.json](overrides.json). The configuration validates the draft and checks the saved revision before replacing this file. The same values drive exact frame export.

```sh
node dist/cli.js frames -c examples/studio/web-film.config.mjs --frames 0,37,138,144,198
```

## Adapt a component

Use `createComponentStudio` from `@finisveld/web-film/studio` in a browser module. This example imports the local build in [live.mjs](live.mjs). A scene's `mount({ id, signal })` can initialize a DOM tree, a framework root or a GPU renderer. Return an object with `seek(sample)` and optional `dispose()`. All three operations can be asynchronous. Pass the signal to resource loaders and release listeners, DOM and GPU resources when the scene exits.

[Scene definitions](scenes.mjs) supply numeric limits, local keyframes and optional chapter labels. All times are milliseconds. The component receives absolute `time`, `localTime`, `duration`, `hold`, `travel`, `progress` and interpolated `parameters`. [The cube](cube.mjs) computes each pose from the sample so reverse seeks and isolated captures work. Local keyframe times stay fixed during retiming. Move or remove any keys beyond a proposed shorter scene before trimming it.

The [capture adapter](capture.mjs) uses the same component for individual clips. The [project configuration](web-film.config.mjs) owns save permissions, validation and mapping to the export clock.
