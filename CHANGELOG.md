# Changelog

## 0.1.1 (December 30, 2026)

- A stop now writes a unique stop marker, `<agent_id>.stop.hold.<id>`, before anything else and without waiting on a lock. While any marker for that agent is present, the agent is stopped. The older plain marker `<agent_id>.stop.hold` is still honored and cleared by an owner lift.
- Marker matching and stale temp file cleanup now check exact file name patterns, so agent IDs such as `bot` and `bot.stop.hold.x` never collide or delete each other's files.
- Invalid `agentId` values (empty, path separators, NUL bytes, or `..`) are refused.
- A missing, rewritten or unreadable kill file no longer clears a recorded stop. The guard also checks the stop markers and its own log, and stays stopped if the latest stop or lift in the log is a stop, or if the log is damaged.
- A `killed` value that is not true or false counts as stopped.
- `lift()` now returns `true` if the stop was lifted, or `false` if a newer stop arrived during the lift (recording `lift_superseded` in the log and keeping the agent stopped). `GlassesStopController.lift()` keeps `HARD_STOP` when a lift is superseded.
- `lift()` refuses directory markers before changing any file, writes `killed: false` with a unique `lift_id` before appending `lift` to the log, and tries to roll back the kill file if the final log write fails. Until that `lift_id` is recorded as the latest lift in the log, the agent stays stopped. Kill files without a `lift_id` (from 0.1.0 or Python 0.2.4) still fall back to checking the latest stop or lift entry in the log.
- If the kill file cannot be written, the stop still takes effect through the marker or the log. `kill()` throws an error if nothing could record the stop, or if it cannot write a new stop marker in some cases while another process holds the switch lock.
- The kill file is now written in one step (temp file, fsync, rename), so a reader does not see half a file, and stale temp files older than 60 seconds are cleaned up.
- An owner lift is refused, and changes nothing, when the guard log is damaged.
- The owner can lift a stop after the kill file was deleted.
- Log stop-state checks now read the log file once, verify its hash chain over that same text, and read the stop state from those same lines. `AuditLog.entries()` now throws on unreadable, broken-link, or invalid logs instead of returning an empty list, while still returning an empty list when no log exists yet.
- Locks: each lock folder (`.tslock`) now holds a random owner token, checked before release, reclaim or writing. The folder is moved into place with its owner record already inside.
- Lock reclaim: a live process on the same host and PID namespace keeps its lock. A crashed process's lock is reclaimed after 250 ms, and a lock folder with no valid owner record after 750 ms. Across hosts, PID namespaces or Linux boot IDs, a lock older than 30 seconds can be taken.
- Windows names: `agentId` values with characters or device names Windows cannot store are refused there.
- Files open in another program: on Windows, `lift()` and state or consent saves retry for up to 1.5 seconds per file. The owner's `lift()` also clears the read-only setting on regular stop marker files.
- Case-insensitive filesystems (Windows and default macOS): agent IDs that differ only by case share one stop state.
- Long paths: if a long path blocks the uniquely named stop marker, `kill()` falls back to the shorter `<agent_id>.stop.hold` marker.
- `lift()` checks the log for a newer stop before recording `lift`.
- On Linux, a crashed lock whose PID was reused by another live process is reclaimed after 250 ms, using the process start time stored in the lock owner record.
- `lift()` checks that it still holds the switch lock before removing stop markers. If it lost the lock, it stops and removes no marker.
- When `kill()` or `lift()` cannot finish writing its records, most errors now say what was written and whether the agent is stopped, may not be stopped, or needs checking. If a new stop marker and the log entry cannot be written while another process holds the switch lock, `kill()` throws an error and the agent may not be stopped.

## 0.1.0 (December 27, 2026)

First release of the TypeScript companion. Version 0.1.0 is live on GitHub and [npm](https://www.npmjs.com/package/ai-glasses-stop-authority). Install with `npm install ai-glasses-stop-authority` and run `npx ai-glasses-stop conform`.

- Three-state machine: `ACTIVE`, `CAPTURE_PAUSED`, `HARD_STOP`. Anyone can pause capture or pull the hard stop. Only the named stop owner can resume or lift.
- Consent gate for camera, microphone, recording and upload, with expiry and withdrawal.
- Built-in stop-authority guard for the allowlist, approvals, the kill file and the shared log. No runtime dependencies.
- SHA-256 hash-chained JSON Lines audit log in the same format as `stop-authority` 0.2.4. Checked by this package's `verify-log` or by `stop-authority verify-log`.
- `ai-glasses-stop conform` runs six stop and consent scenarios and exits 0 only when all six pass and the chain is intact.
- `ai-glasses-stop demo`, a terminal demo that needs no glasses.
- Even Hub adapter typed to the `@evenrealities/even_hub_sdk` event shapes. Checked against the official Even Hub simulator 0.9.5. Not tested on physical glasses.
- Adapter stubs for MemoMind, Even Realities G2, MentraOS and Brilliant Labs, not tested on hardware.
- B2B field inspection checklist example with confirmation gates and a hash-chained job record.
- CI workflow for Ubuntu, macOS and Windows on Node.js 20 and 22. Publish workflow prepared for npm Trusted Publishing.

Beta, not certified. It controls only what is routed through it.
