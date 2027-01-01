---
"@finisveld/web-film": patch
---

Report checkpoint progress only for reusable frames. Check both MP4 lengths before comparing pictures, counting decoded frames when a stream has no index. Reject incomplete AVC boundary data.
