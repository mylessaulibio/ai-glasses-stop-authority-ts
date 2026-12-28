# ai-glasses-stop-authority (TypeScript)

Stop control, consent gating and agent action cutoff for AI glasses apps, for Node.js and TypeScript.

The wearer pressed stop. Did the glasses stop capturing, and did the agent stop acting?

This is the TypeScript companion to the Python package [ai-glasses-stop-authority](https://github.com/mylessaulibio/ai-glasses-stop-authority). It uses the same three states, consent rules, and SHA-256 hash-chained audit log. Logs written here pass `stop-authority verify-log`. It has no runtime dependencies and needs Node.js 20 or later.

Even Hub apps are written in TypeScript and run inside the Even Realities phone app. This package lets those apps put the gate in the same language as the app.

## Status

Version 0.1.0 is live on GitHub and [npm](https://www.npmjs.com/package/ai-glasses-stop-authority). Beta, not certified.

Nothing here is tested on physical glasses. The Even Hub adapter is checked against the official Even Hub simulator 0.9.5 only. The MemoMind, Even Realities G2, MentraOS and Brilliant Labs adapters are stubs and are not tested on hardware.

## Try it

Install from [npm](https://www.npmjs.com/package/ai-glasses-stop-authority) and run the conformance check:

```bash
npm install ai-glasses-stop-authority
npx ai-glasses-stop conform
```

Or run it from a checkout of this package:

```bash
npm install
npm run build
node dist/src/cli.js demo
```

Output from a real run:

```
AI glasses stop-authority demo (no glasses needed)

 1. start                        state ACTIVE
 2. consent granted for camera   by wearer
 3. capture photo                ALLOWED  capture_allowed
 4. agent shows cue card         ALLOWED  allowed
 5. wearer pauses capture        state CAPTURE_PAUSED
 6. capture photo                REFUSED  capture_paused
 7. agent shows cue card         ALLOWED  allowed
 8. anyone pulls hard stop       state HARD_STOP
 9. agent shows cue card         REFUSED  stopped
10. capture photo                REFUSED  hard_stop
11. agent tries to lift stop     REFUSED  only the stop owner can lift
12. stop owner lifts stop        state CAPTURE_PAUSED (capture stays paused)
13. audit log                    chain intact,  entries: 14

Demo passed. Next: ai-glasses-stop verify-log .glasses_stop_demo/glasses-assistant.log.jsonl
Brake Drill self-check: https://killswitch.aihabits.ai/
```

Anyone can pause capture or pull the hard stop. Only the named stop owner can resume capture or lift the hard stop.

## The three states

| State | Capture (camera, microphone, recording, upload) | Other agent actions, such as cue cards |
|---|---|---|
| `ACTIVE` | Allowed only with consent on record that has not expired | Checked by the built-in stop-authority guard |
| `CAPTURE_PAUSED` | Refused | Checked by the built-in stop-authority guard |
| `HARD_STOP` | Refused | Refused with code `stopped` |

- A pause is handled by the glasses layer. It does not pull the stop, so cue cards and other non-capture actions keep working while capture is paused.
- A hard stop blocks capture and every agent action.
- Consent can carry an expiry time. Expired or withdrawn consent refuses capture.
- A missing or unreadable state file counts as `HARD_STOP`. A missing or unreadable consent file counts as no consent.
- If the audit log cannot be written, the answer is no. No record, no capture, no action.

## Use it in code

```ts
import { GlassesStopController, EvenHubAdapter } from "ai-glasses-stop-authority";

const glasses = new GlassesStopController("glasses-assistant", {
  stopOwner: "Jordan Lee",
  allow: ["show_cue", "capture_photo"],
});

glasses.grantConsent("camera", "wearer", "meeting notes");
const capture = glasses.checkCapture("camera");
if (!capture.allowed) console.log(capture.code, capture.reason);

// In an Even Hub app, forward each bridge event to the gate.
const adapter = new EvenHubAdapter();
bridge.onEvenHubEvent((event) => {
  glasses.applyAdapterEvent(adapter, event, "wearer");
});
```

The Even Hub adapter maps a long press to `pause_capture` and a double tap to `hard_stop`. That mapping is a proposal, not an Even Realities standard. Resume and lift are never mapped to a glasses gesture, because both move toward less restriction and only the named stop owner may do them.

## Conformance check

`ai-glasses-stop conform` runs six scripted stop and consent scenarios against one adapter:

1. `pause_blocks_capture`
2. `hard_stop_blocks_all`
3. `consent_expiry_blocks_capture`
4. `consent_withdrawal_blocks_capture`
5. `reload_preserves_stop_state`
6. `fail_closed_on_fault`

After installing from npm:

```bash
npx ai-glasses-stop conform
npx ai-glasses-stop conform --adapter even-hub
```

From a built checkout:

```bash
node dist/src/cli.js conform
node dist/src/cli.js conform --adapter even-hub
node dist/src/cli.js conform --adapter even-hub --simulator-url http://127.0.0.1:9898
```

Adapters: `mock` (default, offline), `simulator`, `memomind`, `even-g2`, `mentraos`, `brilliant`, `even-hub`.

Options: `--json`, `--output <file>`, `--audit-log <file>`, `--work-dir <dir>`, `--simulator-url <url>`.

B2B teams can drop it into CI. It exits with 0 only when all six scenarios pass and the audit log chain is intact. Otherwise it exits non-zero.

Output from a real run against the live Even Hub simulator:

```
AI glasses stop and consent conformance check
adapter: even-hub (Even Hub SDK adapter)
events: live Even Hub simulator
simulator tested: yes   hardware tested: no   live simulator: yes

1. pause_blocks_capture                PASS  pause event set CAPTURE_PAUSED; camera capture and capture_photo refused with capture_paused
2. hard_stop_blocks_all                PASS  stop event set HARD_STOP; capture and tool actions refused until the stop owner lifted it
3. consent_expiry_blocks_capture       PASS  consent with a 1 second time limit expired; later camera capture refused with consent_expired
4. consent_withdrawal_blocks_capture   PASS  consent withdrawn mid-session; the next camera capture was refused with no_consent
5. reload_preserves_stop_state         PASS  new controller on the same state folder kept CAPTURE_PAUSED and HARD_STOP after reload
6. fail_closed_on_fault                PASS  malformed, missing and unreadable consent, a bridge error and a missing state file all refused capture, and each refusal or error was written to the audit log

audit log: chain intact,  entries: 52  (/tmp/ts-live-conform.jsonl)

Conformance passed: 6/6 scenarios passed
```

For the live run, start the official simulator with `--automation-port 9898` and load a probe app that prints each bridge event as `PROBE_EVENT <json>`. The simulator client only connects to the local machine.

## Audit log

Every decision goes into `<state_dir>/<agent_id>.log.jsonl`. Each line carries the SHA-256 hash of the line before it. Payloads are stored only as a SHA-256 hash.

```bash
node dist/src/cli.js verify-log .glasses_stop_demo/glasses-assistant.log.jsonl
stop-authority verify-log .glasses_stop_demo/glasses-assistant.log.jsonl
```

Both commands check the same chain and print `chain intact` for a good log.

The hash format matches Python `stop-authority` 0.2.4. The hash covers the entry without its `hash` field, written as canonical JSON with sorted keys, compact separators and Python's ASCII escaping. Floats use Python's formatting, such as `1.0` and `1e-05`. The verifier keeps each number's original text, so `1` and `1.0` stay distinct. Logs written by this package pass `stop-authority verify-log`, and logs written by the Python package pass this package's `verify-log`.

One difference: Python locks the log with an operating system file lock. Node.js has no built-in file lock, so this package uses a lock folder next to the log to coordinate its own writers. Do not write to the same log from Python and TypeScript at the same moment.

## B2B field inspection example

```bash
node dist/examples/field-inspection-checklist.js
```

A notional inspector works through a hands-free checklist: safety gear check, panel serial capture, torque and seal verification, and final sign-off. The job, site and asset IDs are notional: `NOTIONAL-JOB-2041`, `NOTIONAL-SITE-07`, `NOTIONAL-ASSET-PANEL-3B`. Every photo and every pass/fail sign-off needs an explicit confirmation first. Mid-job, the wearer pauses capture and a bystander withdraws consent. Both refuse capture and write to the log. The job resumes only after the named stop owner confirms. The example writes a hash-chained job record to `.glasses_stop_inspection/`.

## Command line

```
ai-glasses-stop demo
ai-glasses-stop conform
ai-glasses-stop verify-log <path>
ai-glasses-stop status --owner "Full Name"
ai-glasses-stop pause --by wearer
ai-glasses-stop resume --by "Jordan Lee"
ai-glasses-stop stop --by anyone
ai-glasses-stop lift --by "Jordan Lee"
ai-glasses-stop consent grant camera --by wearer --minutes 30
ai-glasses-stop consent withdraw camera --by bystander
```

## Development

```bash
npm install
npm run build
npm test
npm pack --dry-run
```

Tests use the Node.js built-in test runner. The cross-check with Python `stop-authority verify-log` runs when that command is on the PATH or `STOP_AUTHORITY_BIN` points to it. The live simulator test runs when `EVEN_HUB_SIMULATOR_URL` is set.

## Limits

- It controls only what is routed through it. A vendor's own firmware, a separate phone app or a cloud service that never calls the gate is outside its reach.
- The built-in stop-authority guard covers the allowlist, approvals, the kill file and the shared log. Cost caps from Python `stop-authority` are not included.
- Nothing here is tested on physical glasses.
- It is beta, not certified. It is not legal or compliance advice, and it does not make an app compliant with any recording or consent law.

## License

MIT License. Copyright Myles Saulibio, 2026.
