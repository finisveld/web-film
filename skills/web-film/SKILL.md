---
name: web-film
description: Use for AI-assisted film work in projects with web-film.config.mjs. Plan an edit, implement or adjust deterministic scenes, inspect exact frames, compare proof clips, explain cache misses, resume a local render or validate a candidate master.
---

# Web Film

Start in the owning project. Read its AGENTS.md, production notes and film config. Preserve the project's own language, shot IDs, assets, narration and release gates.

## Choose a command

Use the pinned consumer CLI. Pin the exact npm version and commit the lockfile. For a native performance comparison, report the encoder, QP, condition of the cache, worker count, strategy, encoded frames, picture timings and finishing timings. Alternate direct and cold jobs on identical inputs. Keep the shot clocks, keyframe positions and delivery checks equal. Separate a receipt hit from a partial edit. In a Yarn story use `yarn film:picture`. With npm use `npm run --silent film:picture --` or the generated starter's `npm run --silent film --`. In the framework checkout build first and use `node dist/cli.js -c <config>`. Treat configs and project scripts as trusted code.

1. Run the project's preparation script after any reader build change. A fresh portable, layout sheet and source check must agree. Stop at a missing source or mismatched clock. Never relabel a placeholder as production material.
2. Read `schema --json`. Use `status --variant <edition> --json` to find affected shots and estimated work. Compare `changedCount` and `missingCount` with the bounded lists. Use `--limit` to see more or `cache explain <shot> --variant <edition> --json` for individual blocks. Distinguish a changed input from an uncached range. When asked to prepare later work, run `warm --changed --limit 1 --json`. This fills the picture cache without advancing the review queue.
3. Use `frames <shot> --frames 0,1,12 --json` for exact poses. Frame arguments are zero-based offsets in the selected shot. Reports use absolute frame numbers. Inspect the returned PNG files. For long scenes choose meaningful poses from the edit, including the final still and first moving frame.
4. Use `proof <shot> --handles 15 --json` for a local review. Use `proof --changed --limit 1 --json` for a queue. Check `remaining` and repeat as needed. A baseline needs the same shot, handles and profile. Inspect the before, after and difference images and the join. Select `--quality preview` for cheap layout checks. Use the master profile to warm final picture blocks.
5. Run `verify <shot> --handles 15 --json` when introducing a hold, narrowing an input scope, changing rendering or touching a transition. Check the exit code, `comparison.exact`, `comparison.first`, `fallback` and any quarantine. Compare the original reader too. A dense check alone cannot prove the editorial source is correct.
6. Run `render --variant <edition> -o .web-film/picture.mp4 --json` for picture. Repeat the exact command after interruption. Each completed batch is reusable. For a long process use `cache stats --json` or `status --json` to monitor progress. Check that an unchanged repeat reports zero new encodes.
7. Use the project's narration command for narrated stories. Use `master` for a configured finish recipe. Verify the candidate's streams, chapter marks, subtitle content and sound. Keep the previous checked export. Never request paid synthesis, upload assets or publish work without authorization.

## Review audio

Read `audio list --json` and inspect the target before changing a mix. Use `audio solo <cue>` and `audio mute <cue>` to hear both sides. For picture timing use `audio proof <cue> --handles 30`. Compare a named take or mute with `audio ab <cue> --mute <cue> --handles 30`. Keep candidate media local. For a previous snapshot use `audio list -o .web-film/before.json` before editing, then `audio diff --against .web-film/before.json`. Verify the actual joins and check unaffected PCM. An audition never changes the configured master. Use the project's narration workflow to build required private stems.

## Maintain reuse

- Use exact ticks for fractional source time. Derive every visible property from the supplied local sample. Seek forward, repeat, then reverse. Keep resource setup in mount or ready. Release handles on dispose.
- Put data and visual files on the smallest proven owner. Add endpoint dependencies to transitions. Declare shared styles, fonts, geometry, seeds, packages and dynamic assets. Keep the complete reader as reference until parity is measured. An unknown dependency belongs in the shared scope.
- Separate soundtrack, soft subtitles and chapter data from picture. Burned-in captions belong to the scene. Keep edited timelines and clips separate.
- Keep the worker count, encoder, raster mode, segment length and quality fixed when comparing builds. Use `--reload-page` to diagnose page state and `--dense` to bypass reuse. Repair the source of any mismatch.
- For disk pressure inspect `cache stats`, `cache verify` and a dry run of `cache prune`. Pin the needed manifest first. Keep cache objects, private inputs, logs and movies out of Git.

Return paths, variant, half-open range, reused and newly encoded frame counts, decoded differences, remaining risks and local commit IDs. Do not imply approval from a successful render.
