---
"@finisveld/web-film": patch
---

Concurrent calls to `session.close()` now wait for both engines to close and temporary files to be removed. Each caller receives the same result, including cleanup errors.
