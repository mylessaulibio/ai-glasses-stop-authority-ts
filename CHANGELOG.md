# Changelog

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
