# ai-glasses-stop-authority (TypeScript)

Stop control, consent gating and agent action cutoff for AI glasses apps, for Node.js and TypeScript.

The wearer pressed stop. Did the glasses stop capturing, and did the agent stop acting?

This is the TypeScript companion to the Python package [ai-glasses-stop-authority](https://github.com/mylessaulibio/ai-glasses-stop-authority). It uses the same three states, consent rules, and SHA-256 hash-chained audit log. Logs written here pass `stop-authority verify-log`. It has no runtime dependencies and needs Node.js 20 or later.

Even Hub apps are written in TypeScript and run inside the Even Realities phone app. This package lets those apps put the gate in the same language as the app.

## Status

Version 0.1.1 is on GitHub. The [npm package](https://www.npmjs.com/package/ai-glasses-stop-authority) is still 0.1.0 until 0.1.1 is published there. Beta, not certified.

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
- From 0.1.1, a stop writes a unique stop marker, `<state_dir>/<agent_id>.stop.hold.<id>`, before taking any lock, matching Python `stop-authority` 0.2.5. The older plain marker `<state_dir>/<agent_id>.stop.hold` is still honored. While any marker for that agent is present, the agent is stopped. Only an owner lift removes snapshotted markers, and strict name matching prevents collisions between different agent IDs.
- From 0.1.1, the kill file alone is not trusted to say the agent is not stopped. If the kill file is missing, or says not stopped, the guard also checks the stop markers and its own log. A kill file with a `lift_id` counts as stopped until the matching `lift` entry is the latest stop or lift in the log; kill files without a `lift_id` (0.1.0 or Python 0.2.4) fall back to checking the latest stop or lift entry. A log that exists but cannot be read or fails its hash check also counts as stopped. A `killed` value that is not true or false counts as stopped.
- `lift()` returns `true` when it lifts the stop and `false` when a newer stop overtakes it (recording `lift_superseded` in the log and keeping the agent stopped). If a stop marker is a directory, `lift()` refuses before changing any file. If the final log write fails, `lift()` tries to restore the stopped kill file, then throws an error. If the `lift` entry reached the log and the restore also fails, the agent is not stopped. The error says so. Pull the stop again if you still need it.
- A lift begins when it takes its snapshot of the stop markers. A `kill()` that finished before the snapshot counts as an earlier stop and may be lifted. A `kill()` that is still running at the snapshot, or starts after it, leaves the agent stopped once it finishes. Until it finishes, a `lift()` running at the same time can briefly allow the agent. There are two cases where the stop can be lost:
  - A crash or power loss ends `kill()` before it finishes. If it had written nothing, there is no stop. If it had written only part of its records, a `lift()` running at the same time can still clear the stop. A crashed `kill()` cannot warn anyone, so check `isKilled()` and pull the stop again if needed.
  - A long path and a failed log write both prevent a new record while another process holds the switch lock. `kill()` then throws an error, and the agent may not be stopped.
- Keep the state folder outside the agent's write access. That is the real protection. Whoever can delete or rewrite all of the state files (`<agent_id>.kill.json`, `<agent_id>.stop.hold*` and `<agent_id>.log.jsonl`) can still clear a stop, for example by deleting all of them, or by deleting the markers, rewriting the kill file to say not stopped, and appending a lift entry to the log. The log does not prove who wrote a lift.
- If the guard log is damaged, the agent stays stopped. From 0.1.1, the owner's `lift()` then raises an error, says the log is damaged, and changes nothing. To recover, copy the damaged log somewhere safe as evidence, put back a good copy of the log from before the damage, then lift again.
- A stop takes effect at once through its marker, without waiting on any lock. `kill()` then tries the switch lock for at most 0.5 seconds and waits up to 30 seconds for a busy log lock. If the log lock is still busy after that, the marker keeps the agent stopped, but the log has no entry for that stop.
- Each lock folder (`.tslock`) holds a random owner token. The token is checked before release, reclaim or writing.
  - Same host and PID namespace: a live process keeps its lock, even past 30 seconds. A process that waits too long for the log lock gives up and does not write to the log. A lock left by a crashed process is reclaimed after 250 ms.
  - Different hosts or PID namespaces, such as two containers sharing a folder: the package cannot tell whether the lock's owner is still running. A lock older than 30 seconds can be taken, even if its owner is still running. Avoid sharing a state folder this way.
  - On Linux, a lock recorded under a different boot ID also has to be older than 30 seconds before it can be taken, even if the hostname matches. Two machines can have the same hostname.
  - A lock folder with no valid owner record is reclaimed after 750 ms.
  - On Linux, the owner record also stores the process start time, so a crashed lock is still reclaimed after 250 ms if another process now has its PID.
  - On Windows and macOS, a leftover lock folder can stay if its PID now belongs to another live process. Stop every process that uses the state folder, then remove that `.tslock` folder. Do not remove it while any process may still be using the state folder.
- `agentId` must be a plain name without path separators or `..`. On Windows, names with characters Windows cannot store (`*`, `?`, `|`, `"`, `<`, `>`, `:`, control characters), a trailing dot or space, or reserved device names (`CON`, `NUL`, `PRN`, `AUX`, `CONIN$`, `CONOUT$`, `COM0` to `COM9`, `LPT0` to `LPT9`, and `COM`/`LPT` with superscript 1, 2 or 3) are also refused. On case-insensitive filesystems (Windows and default macOS), agent IDs that differ only by case share one stop state, so distinct agents in the same state folder must not differ only by case.
- On Windows, another program can hold the kill file, a stop marker, or a state or consent file open. `lift()` and state or consent saves then retry for up to 1.5 seconds per file.
  - If `lift()` still cannot finish, it throws an error and the agent stays stopped.
  - If a state or consent save still fails, the store throws the file error. The controller returns a failed decision for a pause, resume, lift or consent change. For a hard stop, it ignores the failed state save and reports whether the stop itself is in place.
  - If a consent withdrawal cannot be saved, the controller also tries to pause capture.
  - The owner's `lift()` clears the read-only setting on regular stop marker files before deleting them.
- If a long path blocks creating the uniquely named stop marker, `kill()` falls back to the shorter `<agent_id>.stop.hold` marker, and `lift()` also checks the log for a newer stop before recording `lift`.
- If the log write fails but the stop markers are saved, `kill()` returns without throwing. The caller can check `isKilled()` to see that the agent is stopped.
- If both kill file writes fail but the marker and the log succeed, `kill()` returns without throwing, and `isKilled()` reports the agent stopped. An older 0.1.0 or Python 0.2.4 reader in a shared folder may not see that stop, because it reads only `<agent_id>.kill.json`.
- Upgrade every process that shares a state folder at the same time. If a 0.1.0 process lifts a stop made by 0.1.1, the 0.1.0 process allows actions while 0.1.1 processes stay stopped, because 0.1.0 does not remove stop markers.
- If the state folder cannot be written and no stop has been recorded there yet, a stop cannot be saved. `kill()` then raises an error.
- The Python and TypeScript packages use the same state folder layout, marker format, `lift_id` format, and hash-chained log format. They can read and lift each other's stops when they take turns. Do not let both write to the same agent's log at the exact same moment, because Node.js has no built-in OS file lock and uses lock folders (`.tslock`) while Python uses OS file locks (`.lock`).
- Nothing here is tested on physical glasses.
- It is beta, not certified. It is not legal or compliance advice, and it does not make an app compliant with any recording or consent law.

## License

MIT License. Copyright Myles Saulibio, 2026.
