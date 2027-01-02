# @finisveld/web-film

## 0.3.0-rc.2

### Minor Changes

- fd7ffcb: Add non-destructive audio timelines with local cue auditions, grouped mutes, alternate takes, block caching, synchronized A/B proofs, and narration mixing. Keep existing single-track finishing recipes compatible.
- 96d17e6: Add a local React timeline for real-time web pages and components with chapter navigation, loop rehearsal, streamed audio, editable properties and guarded project saves. Keep capture-only projects compatible.

### Patch Changes

- 7f14241: Concurrent calls to `session.close()` now wait for both engines to close and temporary files to be removed. Each caller receives the same result, including cleanup errors.
- fc8dffb: Open Studio in read-only mode. Require confirmation in the current tab before editing or saving. Lock again after a save or reload and keep pending drafts recoverable.
- a7526d1: Track native capture time separately for each worker count. Serial and parallel jobs still share picture blocks. The first estimate at each worker count starts without a rate, so older mixed samples cannot skew the prediction.
- 7360e58: Allow a reader splice when one edition omits holds and the other has holds only before the shared cut. A change to a hold inside the shared footage still fails validation.
- 9cbc872: Report checkpoint progress only for reusable frames. Check both MP4 lengths before comparing pictures, counting decoded frames when a stream has no index. Reject incomplete AVC boundary data.

## 0.3.0-rc.1

### Patch Changes

- 904d5b3: Reduce cold export time by recycling native worker buffers after ordered writes and reading AVC headers separately from packet timestamps. Set a measured project worker count with encoding.workers, or override it per render. Protect layer ownership during callbacks and reject scene data that cannot round-trip through the cache.
