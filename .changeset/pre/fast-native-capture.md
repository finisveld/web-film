---
"@finisveld/web-film": patch
---

Reduce cold export time by recycling native worker buffers after ordered writes and reading AVC headers separately from packet timestamps. Set a measured project worker count with encoding.workers, or override it per render. Protect layer ownership during callbacks and reject scene data that cannot round-trip through the cache.
