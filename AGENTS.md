# Web Film

For scene work and screening requests follow the [Web Film workflow](skills/web-film/SKILL.md). Use the pinned CLI and machine-readable evidence. Use Studio for live rehearsal and project-authorized edits. Restrict persistence to validated project callbacks and keep review exports separate from masters.

Read the README before changing the renderer. Keep examples self-contained, original and redistributable. Never include user pages, local paths, caches, outputs or recordings in a change.

Use TypeScript in src. Run `npm test` and `npm run format:check`. For scheduling, browser, encoding and mux changes, run `npm run test:render` after setup. Check a real decoded frame and the first motion after a hold. Report the OS, encoder and any untested paths. Maintain the same operation through the CLI and SDK.

Keep generated output in ignored directories. The previous output must survive errors. Always close the renderer session. Publishing a package is a separate release decision.
