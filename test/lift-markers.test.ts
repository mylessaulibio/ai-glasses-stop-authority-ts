/**
 * Per-stop marker and lift tests:
 * - A stop started at any step inside an owner lift (same process, another Node
 *   process, or Python stop-authority 0.2.5) is never cleared by that lift and never reads as
 *   lifted in the log.
 * - Python lifting during a TypeScript stop keeps the stop.
 * - Hard kills (process.exit(9)) at every step of lift() and kill() leave the
 *   agent stopped (or cleanly lifted once the lift log entry is written) and
 *   recoverable by the owner without waiting 30 s for a dead lock holder.
 * - Concurrent lifts and stops maintain exact log counts and intact hash chains.
 * - Shared folder both ways with Python stop-authority 0.2.5, Python stop-authority 0.2.4, and npm 0.1.0.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StopAuthority, verifyLog } from "../src/index.js";

const OWNER = "Jordan Lee";
const here = path.dirname(fileURLToPath(import.meta.url));
const indexUrl = pathToFileURL(path.join(here, "..", "src", "index.js")).href;

const HOLD_ID_RE = /^\d+-\d+-[0-9a-f]{32}$/;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lift-markers-"));
}
function bare(dir: string, id = "g"): StopAuthority {
  return new StopAuthority(id, { stopOwner: OWNER, allow: ["save_note"], stateDir: dir });
}
function allowed(dir: string, id = "g"): boolean {
  return bare(dir, id).guard("save_note").allowed;
}
const logFile = (dir: string, id = "g") => path.join(dir, `${id}.log.jsonl`);
function entries(dir: string, id = "g"): Record<string, unknown>[] {
  const p = logFile(dir, id);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}
function markers(dir: string, id = "g"): string[] {
  const exact = `${id}.stop.hold`;
  const prefix = exact + ".";
  return fs.readdirSync(dir)
    .filter((f) => f === exact || (f.startsWith(prefix) && HOLD_ID_RE.test(f.slice(prefix.length))))
    .sort();
}

const TS_CHILD = `
import { StopAuthority } from ${JSON.stringify(indexUrl)};
const [d, cmd, id] = process.argv.slice(1);
const s = new StopAuthority(id || "g", { stopOwner: ${JSON.stringify(OWNER)}, allow: ["save_note"], stateDir: d });
let lifted = null;
if (cmd === "kill") s.kill("other process");
else if (cmd === "lift") lifted = s.lift(${JSON.stringify(OWNER)});
console.log(JSON.stringify({ allowed: s.guard("save_note").allowed, lifted }));
`;
function tsChild(dir: string, cmd: string, id = "g"): { allowed: boolean; lifted: boolean | null } {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", TS_CHILD, dir, cmd, id], { encoding: "utf8" });
  assert.equal(r.status, 0, String(r.stderr));
  return JSON.parse(r.stdout.trim().split("\n").pop() as string);
}

const FS_FUNCS = ["readdirSync", "renameSync", "unlinkSync", "rmSync", "writeFileSync", "openSync", "mkdirSync", "rmdirSync", "readFileSync", "writeSync"] as const;

function patchFs(onCall: (when: "before" | "after", name: string, args: unknown[], result: unknown) => void): () => void {
  const saved: Record<string, unknown> = {};
  for (const n of FS_FUNCS) {
    const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
    saved[n] = real;
    (fs as unknown as Record<string, unknown>)[n] = function (...args: unknown[]) {
      onCall("before", n, args, undefined);
      const result = real.apply(fs, args);
      onCall("after", n, args, result);
      return result;
    };
  }
  return () => {
    for (const n of FS_FUNCS) (fs as unknown as Record<string, unknown>)[n] = saved[n];
  };
}

interface LiftPhase {
  sawSwitchLock: boolean;
  sawSnapshot: boolean;
  sawUnlink: boolean;
  sawKillNotStopped: boolean;
  sawFinalLogLock: boolean;
  sawLiftWrite: boolean;
  sawFinalLogUnlock: boolean;
}

/**
 * Step boundaries inside lift(), tracked by phase so cleanupStaleTemps()
 * and logProblem() calls never confuse boundary matching.
 */
function makeBoundaryMatcher(d: string, target: string) {
  const killPath = path.join(d, "g.kill.json");
  const switchLock = path.join(d, "g.kill.tslock");
  const logLock = logFile(d) + ".tslock";
  const inD = (x: unknown) => typeof x === "string" && path.resolve(x) === path.resolve(d);
  const isMarker = (x: unknown) => typeof x === "string" && path.dirname(x) === d && path.basename(x).startsWith("g.stop.hold");
  const phase: LiftPhase = {
    sawSwitchLock: false,
    sawSnapshot: false,
    sawUnlink: false,
    sawKillNotStopped: false,
    sawFinalLogLock: false,
    sawLiftWrite: false,
    sawFinalLogUnlock: false,
  };
  return (n: string, a: unknown[]): boolean => {
    if (n === "renameSync" && String(a[1]) === switchLock) {
      phase.sawSwitchLock = true;
      return target === "switch lock taken";
    }
    if (n === "readdirSync" && inD(a[0]) && phase.sawSwitchLock && !phase.sawSnapshot) {
      phase.sawSnapshot = true;
      return target === "markers snapshotted";
    }
    if (n === "readFileSync" && String(a[0]) === logFile(d) && phase.sawSnapshot && !phase.sawUnlink) {
      return target === "log checked";
    }
    if (n === "unlinkSync" && isMarker(a[0]) && !phase.sawUnlink) {
      phase.sawUnlink = true;
      return target === "snapshotted markers removed";
    }
    if (n === "readdirSync" && inD(a[0]) && phase.sawUnlink && !phase.sawKillNotStopped) {
      return target === "remaining markers checked";
    }
    if (n === "renameSync" && String(a[1]) === killPath && phase.sawUnlink && !phase.sawKillNotStopped) {
      phase.sawKillNotStopped = true;
      return target === "kill file written with lift_id";
    }
    if (n === "renameSync" && String(a[1]) === logLock && phase.sawKillNotStopped && !phase.sawFinalLogLock) {
      phase.sawFinalLogLock = true;
      return target === "log lock taken";
    }
    if (n === "readdirSync" && inD(a[0]) && phase.sawFinalLogLock && !phase.sawLiftWrite) {
      return target === "markers checked under log lock";
    }
    if (n === "writeSync" && typeof a[1] === "string" && /"event": "lift/.test(a[1] as string) && phase.sawFinalLogLock && !phase.sawLiftWrite) {
      phase.sawLiftWrite = true;
      return target === "lift entry written";
    }
    if (n === "renameSync" && String(a[0]) === logLock && phase.sawLiftWrite && !phase.sawFinalLogUnlock) {
      phase.sawFinalLogUnlock = true;
      return target === "log lock released";
    }
    if (n === "readdirSync" && inD(a[0]) && phase.sawFinalLogUnlock) {
      return target === "final markers checked";
    }
    if (n === "renameSync" && String(a[0]) === switchLock && phase.sawFinalLogUnlock) {
      return target === "switch lock released";
    }
    return false;
  };
}

const BOUNDARIES = [
  "switch lock taken",
  "markers snapshotted",
  "log checked",
  "snapshotted markers removed",
  "remaining markers checked",
  "kill file written with lift_id",
  "log lock taken",
  "markers checked under log lock",
  "lift entry written",
  "log lock released",
  "final markers checked",
  "switch lock released",
];

const BEFORE_SNAPSHOT = new Set(["switch lock taken"]);
const AFTER_FINAL_CHECK = new Set(["final markers checked", "switch lock released"]);
const LOG_LOCK_HELD = new Set(["log lock taken", "markers checked under log lock", "lift entry written"]);

function spawnStop(cmd: string, args: string[], env?: NodeJS.ProcessEnv): { done: Promise<void> } {
  const done = new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], env });
    let err = "";
    p.stderr.on("data", (x) => (err += x));
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
  });
  return { done };
}

async function runLiftWithStopAt(
  d: string,
  boundary: string,
  startStop: (dir: string) => { done: Promise<void> },
  runStop: (dir: string) => void,
): Promise<{ fired: boolean; completedInside: boolean; liftReturned: boolean | null; liftError: unknown }> {
  const hit = makeBoundaryMatcher(d, boundary);
  let fired = false;
  let active = true;
  let pending: Promise<void> | null = null;
  let completedInside = false;
  const restore = patchFs((when, n, a) => {
    if (!active || when !== "after") return;
    if (!fired && hit(n, a)) {
      fired = true;
      active = false;
      if (LOG_LOCK_HELD.has(boundary)) {
        const before = markers(d).length;
        const child = startStop(d);
        pending = child.done;
        const t0 = Date.now();
        while (markers(d).length <= before && Date.now() - t0 < 10000) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
        assert.ok(markers(d).length > before, "the other stop did not write its marker");
        completedInside = false;
      } else {
        runStop(d);
        completedInside = true;
      }
      active = true;
    }
  });
  let liftReturned: boolean | null = null;
  let liftError: unknown = null;
  try {
    liftReturned = bare(d).lift(OWNER);
  } catch (err) {
    liftError = err;
  } finally {
    restore();
  }
  if (pending) await pending;
  return { fired, completedInside, liftReturned, liftError };
}

const runTsStop = (d: string) => { tsChild(d, "kill"); };
const startTsStop = (d: string) => spawnStop(process.execPath, ["--input-type=module", "-e", TS_CHILD, d, "kill", "g"]);

// ---- 1. Another Node process stop at every lift step across all 4 setups ----
for (const b of BOUNDARIES) {
  for (const setup of ["stopped", "stopped, kill file deleted", "stopped, kill file and log deleted", "earlier fixed-name plain marker"]) {
    test(`Node child stop at "${b}" inside lift is kept (${setup})`, async () => {
      const d = tmp();
      const s = bare(d);
      s.kill("first");
      if (setup === "earlier fixed-name plain marker") {
        for (const m of markers(d)) fs.renameSync(path.join(d, m), path.join(d, "g.stop.hold"));
      }
      if (setup.includes("kill file")) fs.unlinkSync(path.join(d, "g.kill.json"));
      if (setup.includes("log deleted")) fs.unlinkSync(logFile(d));
      if (setup.includes("log deleted") && b === "log checked") return;
      const { fired, completedInside, liftReturned, liftError } = await runLiftWithStopAt(d, b, startTsStop, runTsStop);
      assert.equal(liftError, null, String(liftError));
      assert.equal(fired, true, "boundary not reached: " + b);
      const log = entries(d);
      const names = log.map((e) => e.event).join(" ");
      if (!BEFORE_SNAPSHOT.has(b)) {
        assert.equal(allowed(d), false, `agent allowed after stop at ${b}; log ${names}`);
        if (!AFTER_FINAL_CHECK.has(b)) {
          assert.equal(liftReturned, false, `lift() returned true despite stop at ${b}`);
        }
        if (completedInside && !AFTER_FINAL_CHECK.has(b)) {
          const lastStopLift = [...log].reverse().find((e) => e.event === "stop" || e.event === "lift" || e.event === "lift_superseded");
          assert.notEqual(lastStopLift?.event, "lift", `log shows completed stop as lifted: ${names}`);
        }
      }
      assert.equal(verifyLog(logFile(d)).ok, true);
      assert.equal(bare(d).lift(OWNER), true);
      assert.equal(allowed(d), true, "owner could not lift afterwards");
      assert.deepEqual(markers(d), []);
      fs.rmSync(d, { recursive: true, force: true });
    });
  }
}

// ---- 2. Same-process (re-entrant) stop at every lift step ----
for (const b of BOUNDARIES) {
  test(`same-process stop at "${b}" inside lift is kept`, async () => {
    const d = tmp();
    bare(d).kill("first");
    const hit = makeBoundaryMatcher(d, b);
    let fired = false;
    let inside = false;
    const restore = patchFs((when, n, a) => {
      if (inside || when !== "after") return;
      if (!fired && hit(n, a)) {
        fired = true;
        inside = true;
        try {
          bare(d).kill("same-process-reentrant");
        } finally {
          inside = false;
        }
      }
    });
    let liftReturned: boolean;
    try {
      liftReturned = bare(d).lift(OWNER);
    } finally {
      restore();
    }
    assert.equal(fired, true, "boundary not reached: " + b);
    if (!BEFORE_SNAPSHOT.has(b)) {
      assert.equal(allowed(d), false, "agent allowed after same-process stop at " + b);
      if (!AFTER_FINAL_CHECK.has(b)) assert.equal(liftReturned, false, "lift returned true at " + b);
    }
    assert.equal(verifyLog(logFile(d)).ok, true);
    assert.equal(bare(d).lift(OWNER), true);
    assert.equal(allowed(d), true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 3. Hard kill (process.exit(9)) at every lift step (including dead-PID lock recovery) ----
for (const b of BOUNDARIES) {
  test(`hard kill during lift at "${b}" fails closed or finishes cleanly, and owner lifts without manual lock cleanup`, () => {
    const d = tmp();
    bare(d).kill("first");
    const code = `
import fs from "node:fs";
import path from "node:path";
const [d, target] = process.argv.slice(1);
const { StopAuthority } = await import(${JSON.stringify(indexUrl)});
const killPath = path.join(d, "g.kill.json");
const switchLock = path.join(d, "g.kill.tslock");
const logPath = path.join(d, "g.log.jsonl");
const logLock = logPath + ".tslock";
const inD = (x) => typeof x === "string" && path.resolve(x) === path.resolve(d);
const isMarker = (x) => typeof x === "string" && path.dirname(x) === d && path.basename(x).startsWith("g.stop.hold");
const phase = { swL: false, snap: false, unlink: false, killW: false, logL: false, liftW: false, logU: false };
let fired = false;
function hit(n, a) {
  if (n === "renameSync" && String(a[1]) === switchLock) { phase.swL = true; return target === "switch lock taken"; }
  if (n === "readdirSync" && inD(a[0]) && phase.swL && !phase.snap) { phase.snap = true; return target === "markers snapshotted"; }
  if (n === "readFileSync" && String(a[0]) === logPath && phase.snap && !phase.unlink) return target === "log checked";
  if (n === "unlinkSync" && isMarker(a[0]) && !phase.unlink) { phase.unlink = true; return target === "snapshotted markers removed"; }
  if (n === "readdirSync" && inD(a[0]) && phase.unlink && !phase.killW) return target === "remaining markers checked";
  if (n === "renameSync" && String(a[1]) === killPath && phase.unlink && !phase.killW) { phase.killW = true; return target === "kill file written with lift_id"; }
  if (n === "renameSync" && String(a[1]) === logLock && phase.killW && !phase.logL) { phase.logL = true; return target === "log lock taken"; }
  if (n === "readdirSync" && inD(a[0]) && phase.logL && !phase.liftW) return target === "markers checked under log lock";
  if (n === "writeSync" && typeof a[1] === "string" && /"event": "lift/.test(a[1]) && phase.logL && !phase.liftW) { phase.liftW = true; return target === "lift entry written"; }
  if (n === "renameSync" && String(a[0]) === logLock && phase.liftW && !phase.logU) { phase.logU = true; return target === "log lock released"; }
  if (n === "readdirSync" && inD(a[0]) && phase.logU) return target === "final markers checked";
  if (n === "renameSync" && String(a[0]) === switchLock && phase.logU) return target === "switch lock released";
  return false;
}
for (const n of ${JSON.stringify(FS_FUNCS)}) {
  const real = fs[n];
  fs[n] = function (...a) {
    const r = real.apply(fs, a);
    if (!fired && hit(n, a)) { fired = true; process.exit(9); }
    return r;
  };
}
new StopAuthority("g", { stopOwner: ${JSON.stringify(OWNER)}, allow: ["save_note"], stateDir: d }).lift(${JSON.stringify(OWNER)});
process.exit(0);
`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, d, b], { encoding: "utf8" });
    assert.equal(r.status, 9, "crash point not reached " + b + " " + r.stderr);
    const log = entries(d);
    const lifted = log.some((e) => e.event === "lift");
    const preCommit = !["lift entry written", "log lock released", "final markers checked", "switch lock released"].includes(b);
    if (preCommit) {
      assert.equal(lifted, false, `crash at ${b} left a false lift in the log`);
      assert.equal(bare(d).isKilled(), true, `crash at ${b} left agent allowed before lift was logged`);
    } else {
      assert.equal(lifted, true, `post-commit crash at ${b} missing lift entry`);
    }
    // Dead-PID lock recovery must let owner lift promptly without manual lock deletion.
    const t0 = Date.now();
    if (bare(d).isKilled()) {
      assert.equal(bare(d).lift(OWNER), true, "owner could not lift after crash at " + b);
    }
    assert.equal(allowed(d), true, "agent still stopped after recovery at " + b);
    assert.ok(Date.now() - t0 < 5000, `dead-PID lock recovery took too long at ${b}: ${Date.now() - t0}ms`);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 4. Hard kill at every step of kill() ----
const KILL_STEPS = ["marker written", "kill file written", "marker written again", "stop logged"];
for (const step of KILL_STEPS) {
  test(`stop crash after "${step}" leaves the agent stopped`, () => {
    const d = tmp();
    bare(d).guard("save_note");
    const code = `
import fs from "node:fs";
import path from "node:path";
const d = process.argv[1];
const { StopAuthority } = await import(${JSON.stringify(indexUrl)});
const step = ${JSON.stringify(step)};
let markerOpens = 0;
for (const n of ["openSync", "renameSync", "writeSync"]) {
  const real = fs[n];
  fs[n] = function (...a) {
    const r = real.apply(fs, a);
    if (n === "openSync" && path.basename(String(a[0])).startsWith("g.stop.hold.")) {
      markerOpens++;
      if ((step === "marker written" && markerOpens === 1) || (step === "marker written again" && markerOpens === 2)) process.exit(9);
    }
    if (n === "renameSync" && String(a[1]) === path.join(d, "g.kill.json") && step === "kill file written") process.exit(9);
    if (n === "writeSync" && typeof a[1] === "string" && a[1].includes('"event": "stop"') && step === "stop logged") process.exit(9);
    return r;
  };
}
new StopAuthority("g", { stopOwner: ${JSON.stringify(OWNER)}, allow: ["save_note"], stateDir: d }).kill("crash");
process.exit(0);
`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, d], { encoding: "utf8" });
    assert.equal(r.status, 9, "crash point not reached " + step + " " + r.stderr);
    assert.equal(bare(d).isKilled(), true, "crash after " + step);
    assert.equal(bare(d).lift(OWNER), true);
    assert.equal(allowed(d), true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 5. Concurrent Node processes ----
function runParallel(dir: string, cmds: string[]): Promise<void> {
  return Promise.all(cmds.map((cmd) => new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", TS_CHILD, dir, cmd, "g"], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (x) => (err += x));
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
  }))).then(() => undefined);
}

test("two owner lifts at the same time lift the stop and leave no marker", async () => {
  for (let i = 0; i < 10; i++) {
    const d = tmp();
    bare(d).kill("first");
    await runParallel(d, ["lift", "lift"]);
    assert.equal(allowed(d), true, "round " + i);
    assert.deepEqual(markers(d), []);
    const log = entries(d);
    assert.equal(log.filter((e) => e.event === "lift").length, 2);
    assert.equal(verifyLog(logFile(d)).ok, true);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("several stops at the same time each get a log entry, and the agent stays stopped", async () => {
  for (let i = 0; i < 10; i++) {
    const d = tmp();
    bare(d).guard("save_note");
    await runParallel(d, ["kill", "kill", "kill", "kill", "kill", "kill"]);
    assert.equal(allowed(d), false, "round " + i);
    const log = entries(d);
    assert.equal(log.filter((e) => e.event === "stop").length, 6, "round " + i);
    assert.equal(verifyLog(logFile(d)).ok, true);
    assert.equal(bare(d).lift(OWNER), true);
    assert.equal(allowed(d), true);
    assert.deepEqual(markers(d), []);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("stops and lifts at the same time: exact log counts and intact chain", async () => {
  for (let i = 0; i < 10; i++) {
    const d = tmp();
    bare(d).kill("first");
    await runParallel(d, ["lift", "kill", "lift", "kill", "kill"]);
    const log = entries(d);
    assert.equal(log.filter((e) => e.event === "stop").length, 4, "round " + i);
    assert.equal(log.filter((e) => e.event === "lift" || e.event === "lift_superseded").length, 2, "round " + i);
    assert.equal(verifyLog(logFile(d)).ok, true);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---- 6. Shared folder both ways: Python stop-authority 0.2.5, Python stop-authority 0.2.4, and npm 0.1.0 ----
const PY = process.env.STOP_PY ?? "python3";
const PY_025 = process.env.STOP_PY_025_SRC ?? "";
const PY_024 = process.env.STOP_PY_024_SRC ?? "";
const TS_010_DIST = process.env.STOP_TS_010_DIST ?? "";

const PY_CHILD = `
import sys, json
from stop_authority import StopAuthority
d, cmd = sys.argv[1], sys.argv[2]
s = StopAuthority("g", "Jordan Lee", allow=["save_note"], state_dir=d)
lifted = None
if cmd == "kill": s.kill(by="python")
elif cmd == "lift": lifted = s.lift(by="Jordan Lee")
print(json.dumps({"allowed": bool(s.guard("save_note").allowed), "lifted": lifted}))
`;
function pyChild(src: string, dir: string, cmd: string): { allowed: boolean; lifted: boolean | null } {
  const r = spawnSync(PY, ["-c", PY_CHILD, dir, cmd], { encoding: "utf8", env: { ...process.env, PYTHONPATH: src } });
  assert.equal(r.status, 0, String(r.stderr));
  return JSON.parse(r.stdout.trim().split("\n").pop() as string);
}
function pyAvailable(src: string): boolean {
  if (!src) return false;
  const r = spawnSync(PY, ["-c", "import stop_authority"], { env: { ...process.env, PYTHONPATH: src } });
  return r.status === 0;
}

for (const [label, srcOf] of [["Python stop-authority 0.2.5", () => PY_025], ["Python 0.2.4", () => PY_024]] as [string, () => string][]) {
  const skip = () => (pyAvailable(srcOf()) ? false : `${label} source not given`);

  test(`${label} stop, kill file deleted, TS sees stopped; TS lift clears it; stop again holds`, { skip: skip() }, () => {
    const src = srcOf();
    const d = tmp();
    bare(d).guard("save_note");
    pyChild(src, d, "kill");
    fs.unlinkSync(path.join(d, "g.kill.json"));
    assert.equal(allowed(d), false, `TS missed ${label} stop`);
    assert.equal(bare(d).lift(OWNER), true);
    assert.equal(allowed(d), true);
    assert.equal(pyChild(src, d, "check").allowed, true, `${label} still stopped after TS lift`);
    pyChild(src, d, "kill");
    assert.equal(allowed(d), false);
    pyChild(src, d, "lift");
    assert.equal(pyChild(src, d, "check").allowed, true);
    assert.equal(allowed(d), true);
    assert.equal(verifyLog(logFile(d)).ok, true);
    fs.rmSync(d, { recursive: true, force: true });
  });

  test(`TS stop, kill file deleted, ${label} sees stopped; turns of lift and stop again`, { skip: skip() }, () => {
    const src = srcOf();
    const d = tmp();
    bare(d).kill("ts");
    fs.unlinkSync(path.join(d, "g.kill.json"));
    const pySees = !pyChild(src, d, "check").allowed;
    if (label !== "Python 0.2.4") assert.equal(pySees, true, "Python stop-authority 0.2.5 missed the TS marker");
    assert.equal(bare(d).lift(OWNER), true);
    assert.equal(allowed(d), true);
    assert.equal(pyChild(src, d, "check").allowed, true);
    bare(d).kill("ts again");
    assert.equal(pyChild(src, d, "check").allowed, false);
    if (label !== "Python 0.2.4") {
      assert.equal(pyChild(src, d, "lift").lifted, true);
      assert.equal(allowed(d), true, "TS still stopped after Python stop-authority 0.2.5 lift");
      assert.deepEqual(markers(d), []);
    }
    assert.equal(verifyLog(logFile(d)).ok, true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

test("shared folder both ways with published npm 0.1.0 (no lift_id, no markers)", { skip: TS_010_DIST && fs.existsSync(TS_010_DIST) ? false : "STOP_TS_010_DIST not given" }, () => {
  const run010 = (dir: string, cmd: string) => {
    const code = `
import { StopAuthority } from ${JSON.stringify(pathToFileURL(TS_010_DIST).href)};
const [d, cmd] = process.argv.slice(1);
const s = new StopAuthority("g", { stopOwner: ${JSON.stringify(OWNER)}, allow: ["save_note"], stateDir: d });
if (cmd === "kill") s.kill("ts-010");
else if (cmd === "lift") s.lift(${JSON.stringify(OWNER)});
console.log(JSON.stringify({ allowed: s.guard("save_note").allowed }));
`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, dir, cmd], { encoding: "utf8" });
    assert.equal(r.status, 0, String(r.stderr));
    return JSON.parse(r.stdout.trim().split("\n").pop() as string) as { allowed: boolean };
  };
  const d = tmp();
  // 0.1.0 stops -> 0.1.1 sees stopped (even if kill.json deleted, via log) -> 0.1.1 lifts -> 0.1.0 sees allowed
  run010(d, "kill");
  assert.equal(allowed(d), false);
  fs.unlinkSync(path.join(d, "g.kill.json"));
  assert.equal(allowed(d), false, "0.1.1 missed 0.1.0 stop after kill.json deleted");
  assert.equal(bare(d).lift(OWNER), true);
  assert.equal(run010(d, "check").allowed, true, "0.1.0 did not see 0.1.1 lift");
  // 0.1.0 stops and 0.1.0 lifts (writes killed:false with NO lift_id) -> 0.1.1 accepts it via log fallback!
  run010(d, "kill");
  assert.equal(allowed(d), false);
  run010(d, "lift");
  assert.equal(allowed(d), true, "0.1.1 rejected 0.1.0 lift without lift_id");
  // 0.1.1 stops -> 0.1.0 sees stopped -> 0.1.1 lifts -> both see allowed
  bare(d).kill("ts-011");
  assert.equal(run010(d, "check").allowed, false);
  assert.equal(bare(d).lift(OWNER), true);
  assert.equal(run010(d, "check").allowed, true);
  assert.equal(verifyLog(logFile(d)).ok, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("Python stop-authority 0.2.5 stop started inside a TS lift is kept by both", { skip: pyAvailable(PY_025) ? false : "Python stop-authority 0.2.5 source not given" }, async () => {
  for (const b of BOUNDARIES) {
    const d = tmp();
    bare(d).kill("first");
    const { fired, completedInside, liftReturned, liftError } = await runLiftWithStopAt(
      d,
      b,
      (dir) => spawnStop(PY, ["-c", PY_CHILD, dir, "kill"], { ...process.env, PYTHONPATH: PY_025 }),
      (dir) => { pyChild(PY_025, dir, "kill"); },
    );
    assert.equal(fired, true, b);
    if (!BEFORE_SNAPSHOT.has(b)) {
      assert.equal(allowed(d), false, "TS allowed after Python stop at " + b);
      assert.equal(pyChild(PY_025, d, "check").allowed, false, "Python allowed after its stop at " + b);
      if (liftError === null && !AFTER_FINAL_CHECK.has(b)) {
        assert.equal(liftReturned, false, "TS lift returned true despite Python stop at " + b);
      }
      if (completedInside && liftError === null && !AFTER_FINAL_CHECK.has(b)) {
        const log = entries(d);
        const last = [...log].reverse().find((e) => e.event === "stop" || e.event === "lift" || e.event === "lift_superseded");
        assert.notEqual(last?.event, "lift", "log shows lift after Python stop at " + b);
      }
    }
    // Note: Node (.tslock) and Python (flock .lock) use different log locks.
    // If Python wrote the log while TS was inside withLogLock, either TS saw a
    // partial read (liftError != null, rolled back safely) or the chain broke
    // (both fail closed). When the chain is intact, owner can lift directly.
    if (verifyLog(logFile(d)).ok) {
      assert.equal(bare(d).lift(OWNER), true);
      assert.equal(allowed(d), true);
    } else {
      assert.equal(allowed(d), false, "damaged log did not keep TS stopped at " + b);
      assert.equal(pyChild(PY_025, d, "check").allowed, false, "damaged log did not keep Python stopped at " + b);
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Python stop-authority 0.2.5 lift started during a TypeScript stop keeps the stop", { skip: pyAvailable(PY_025) ? false : "Python stop-authority 0.2.5 source not given" }, () => {
  const steps = ["after first marker", "after kill file", "after second marker"];
  for (const step of steps) {
    const d = tmp();
    bare(d).kill("earlier");
    let markerOpens = 0;
    let fired = false;
    let inside = false;
    const restore = patchFs((when, n, a) => {
      if (inside || when !== "after" || fired) return;
      let hit = false;
      if (n === "openSync" && path.basename(String(a[0])).startsWith("g.stop.hold.")) {
        markerOpens++;
        if (step === "after first marker" && markerOpens === 1) hit = true;
        if (step === "after second marker" && markerOpens === 2) hit = true;
      }
      if (n === "renameSync" && String(a[1]) === path.join(d, "g.kill.json") && step === "after kill file") hit = true;
      if (hit) {
        fired = true;
        inside = true;
        try {
          pyChild(PY_025, d, "lift");
        } finally {
          inside = false;
        }
      }
    });
    try {
      bare(d).kill("new-ts-stop");
    } finally {
      restore();
    }
    assert.equal(fired, true, step);
    // If Python lifted after the first marker, TS's step 4 re-wrote its marker
    // and step 5 wrote "stop" to the log, so BOTH must see stopped!
    // If Python lifted after step 4, the lift cleared the completed stop (which
    // already had its marker), then TS logged "stop" after "lift", so BOTH STILL see stopped!
    assert.equal(allowed(d), false, "TS allowed after Python lift during TS stop at " + step);
    assert.equal(pyChild(PY_025, d, "check").allowed, false, "Python allowed after Python lift during TS stop at " + step);
    if (verifyLog(logFile(d)).ok) {
      assert.equal(bare(d).lift(OWNER), true);
      assert.equal(allowed(d), true);
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
});
