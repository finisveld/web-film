---
"@finisveld/web-film": patch
---

Track native capture time separately for each worker count. Serial and parallel jobs still share picture blocks. The first estimate at each worker count starts without a rate, so older mixed samples cannot skew the prediction.
