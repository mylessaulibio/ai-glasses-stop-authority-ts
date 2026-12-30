import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireDirLock,
  assertDirLockOwned,
  AuditLog,
  readAndVerifyLog,
  verifyLog,
  winRetryRename,
} from "../src/audit.js";
import { StateStore } from "../src/states.js";
import { checkAgentId, isCaseInsensitiveFs, StopAuthority } from "../src/stopAuthority.js";

const OWNER = "Myles Saulibio";
const here = path.dirname(fileURLToPath(import.meta.url));
const auditUrl = pathToFileURL(path.join(here, "..", "src", "audit.js")).href;
const indexUrl = pathToFileURL(path.join(here, "..", "src", "index.js")).href;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

function tmp(tag = "locks-and-concurrent-stops"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-glasses-${tag}-`));
}

function bare(d: string, agentId = "g"): StopAuthority {
  return new StopAuthority(agentId, { stopOwner: OWNER, allow: ["save_note"], stateDir: d });
}

// ---- 1. Single-read parseLogStopState() and fail-closed AuditLog.entries() ----

test("parseLogStopState reads log once: torn append on second read cannot allow action (missing kill.json)", () => {
  const d = tmp("double-read-missing");
  const s = bare(d);
  s.kill("wearer", "stop now");
  fs.unlinkSync(path.join(d, "g.kill.json"));
  for (const f of fs.readdirSync(d)) {
    if (f.startsWith("g.stop.hold")) fs.unlinkSync(path.join(d, f));
  }
  assert.equal(s.isKilled(), true);

  const logPath = path.join(d, "g.log.jsonl");
  const realRead = fs.readFileSync;
  let reads = 0;
  (fs as unknown as Record<string, unknown>).readFileSync = function (p: fs.PathOrFileDescriptor, ...rest: unknown[]) {
    const out = (realRead as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    if (String(p) === logPath) {
      reads += 1;
      if (reads === 2) return String(out) + '{"event":"decision","partial":';
    }
    return out;
  };
  try {
    assert.equal(s.isKilled(), true, "isKilled() must stay true");
    assert.equal(reads, 1, "parseLogStopState should only read the log once when intact");
    reads = 0;
    const dec = s.guard("save_note");
    assert.equal(dec.allowed, false, "guard() must refuse action");
  } finally {
    (fs as unknown as Record<string, unknown>).readFileSync = realRead;
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test("parseLogStopState reads log once: torn read on legacy kill.json without lift_id stays stopped", () => {
  const d = tmp("double-read-legacy");
  const s = bare(d);
  s.kill("wearer", "stop now");
  for (const f of fs.readdirSync(d)) {
    if (f.startsWith("g.stop.hold")) fs.unlinkSync(path.join(d, f));
  }
  fs.writeFileSync(path.join(d, "g.kill.json"), JSON.stringify({ killed: false, lifted_by: OWNER }));
  assert.equal(s.isKilled(), true);

  const logPath = path.join(d, "g.log.jsonl");
  const realRead = fs.readFileSync;
  let reads = 0;
  (fs as unknown as Record<string, unknown>).readFileSync = function (p: fs.PathOrFileDescriptor, ...rest: unknown[]) {
    const out = (realRead as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    if (String(p) === logPath) {
      reads += 1;
      // Inject torn data on first read (lock-free path), clean on retry under lock
      if (reads === 1) return String(out) + '{"event":"decision","partial":';
    }
    return out;
  };
  try {
    assert.equal(s.isKilled(), true);
    assert.equal(reads, 2, "torn first read must retry once under log lock");
    reads = 0;
    assert.equal(s.guard("save_note").allowed, false);
  } finally {
    (fs as unknown as Record<string, unknown>).readFileSync = realRead;
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test("AuditLog.entries() distinguishes missing log ([]) from corrupt or unreadable log (throws)", () => {
  const d = tmp("entries-fail-closed");
  const logPath = path.join(d, "g.log.jsonl");
  const log = new AuditLog(logPath);
  assert.deepEqual(log.entries(), [], "missing log should return []");
  assert.equal(readAndVerifyLog(logPath).status, "missing");

  // Corrupt JSON line must throw, never return []
  fs.writeFileSync(logPath, '{"event":"stop"}\n{"broken":');
  assert.throws(() => log.entries(), SyntaxError);
  assert.equal(readAndVerifyLog(logPath).status, "error");

  // Non-object JSON line must throw
  fs.writeFileSync(logPath, "123\n");
  assert.throws(() => log.entries(), SyntaxError);
  assert.equal(readAndVerifyLog(logPath).status, "error");

  // Unreadable file must throw on POSIX non-root
  if (!isRoot && process.platform !== "win32") {
    fs.writeFileSync(logPath, '{"event":"stop"}\n');
    fs.chmodSync(logPath, 0o000);
    try {
      assert.throws(() => log.entries());
      const res = readAndVerifyLog(logPath);
      assert.equal(res.status, "error");
      assert.match(res.verify.message, /cannot read log/);
    } finally {
      fs.chmodSync(logPath, 0o644);
    }
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test("dangling symlink log and state file are reported as errors, not missing", (t) => {
  const d = tmp("dangling-links");
  const logPath = path.join(d, "g.log.jsonl");
  const statePath = path.join(d, "glasses-state.json");
  try {
    fs.symlinkSync(path.join(d, "missing-target-1"), logPath);
    fs.symlinkSync(path.join(d, "missing-target-2"), statePath);
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("Windows symlink creation requires Administrator or Developer Mode");
      return;
    }
    throw err;
  }
  const log = new AuditLog(logPath);
  assert.throws(() => log.entries());
  const rv = readAndVerifyLog(logPath);
  assert.equal(rv.status, "error");
  assert.match(rv.verify.message, /broken link/);

  const st = new StateStore(statePath).read();
  assert.equal(st.readable, false);
  assert.equal(st.missing, false);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 2. Lock ownership, atomic release/reclaim, live-holder protection, container PID namespaces ----

test("multi-process: Holder A release() cannot delete Holder B's fresh lock after external replacement", async () => {
  const d = tmp("lock-release-token");
  const lockDir = path.join(d, "g.log.jsonl.tslock");
  const releaseA = acquireDirLock(lockDir, { timeoutMs: 2000, staleMs: 30000, allowReentrant: false });
  assert.ok(releaseA, "A acquired");

  // Externally remove A's lock (simulating cross-host takeover or external cleanup)
  fs.rmSync(lockDir, { recursive: true, force: true });

  // Spawn Holder B in another process to acquire a fresh lock and hold it
  const readyFile = path.join(d, "ready");
  const goFile = path.join(d, "go");
  const childCode = `
    import fs from "node:fs";
    import { acquireDirLock } from ${JSON.stringify(auditUrl)};
    const [lockDir, readyFile, goFile] = process.argv.slice(1);
    const rel = acquireDirLock(lockDir, { timeoutMs: 3000, staleMs: 30000, allowReentrant: false });
    if (!rel) process.exit(2);
    fs.writeFileSync(readyFile, String(process.pid));
    while (!fs.existsSync(goFile)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    const owner = fs.existsSync(lockDir + "/owner") ? fs.readFileSync(lockDir + "/owner", "utf8") : "GONE";
    console.log(JSON.stringify({ pid: process.pid, owner }));
    rel();
  `;
  const childB = spawn(process.execPath, ["--input-type=module", "-e", childCode, lockDir, readyFile, goFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  childB.stdout.on("data", (c) => { out += c; });
  while (!fs.existsSync(readyFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);

  // Holder A wakes up and calls releaseA() — must NOT delete Holder B's lock!
  releaseA();
  assert.equal(fs.existsSync(lockDir), true, "Holder A deleted Holder B's lock!");

  // Holder C must NOT be able to acquire while Holder B still holds it
  const releaseC = acquireDirLock(lockDir, { timeoutMs: 150, staleMs: 30000, allowReentrant: false });
  assert.equal(releaseC, null, "Holder C entered while Holder B held the lock!");

  fs.writeFileSync(goFile, "1");
  const code = await new Promise<number | null>((r) => childB.on("exit", r));
  assert.equal(code, 0);
  const parsed = JSON.parse(out.trim());
  assert.match(parsed.owner, new RegExp(`pid=${parsed.pid}`));
  fs.rmSync(d, { recursive: true, force: true });
});

test("atomic releaseDirLock move-verify-restore restores B's lock if replaced mid-release", () => {
  const d = tmp("lock-release-race");
  const lockDir = path.join(d, "race-rel.tslock");
  const releaseA = acquireDirLock(lockDir, { timeoutMs: 2000, staleMs: 30000, allowReentrant: false });
  assert.ok(releaseA);

  const realRename = fs.renameSync;
  let injected = false;
  const bOwner = `pid=99998\nhost=${os.hostname()}\ntoken=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\npidns=\nboot=`;
  (fs as unknown as Record<string, unknown>).renameSync = function (src: fs.PathLike, dst: fs.PathLike) {
    if (!injected && String(src) === lockDir && String(dst).includes(".rel.")) {
      injected = true;
      // Right before A's renameSync, replace lockDir with B's lock
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "owner"), bOwner);
    }
    return realRename.call(fs, src, dst);
  };
  try {
    releaseA();
  } finally {
    (fs as unknown as Record<string, unknown>).renameSync = realRename;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(lockDir), true, "B's lock was not restored!");
  assert.equal(fs.readFileSync(path.join(lockDir, "owner"), "utf8"), bOwner);
  fs.rmSync(d, { recursive: true, force: true });
});

test("concurrent stale-lock reclaim TOCTOU restores B's fresh lock instead of deleting it", () => {
  const d = tmp("reclaim-toctou");
  const lockDir = path.join(d, "race.tslock");
  fs.mkdirSync(lockDir);
  const old = new Date(Date.now() - 35000);
  fs.utimesSync(lockDir, old, old);

  const realLstat = fs.lstatSync;
  let injected = false;
  const bOwner = `pid=${process.pid}\nhost=${os.hostname()}\ntoken=cccccccccccccccccccccccccccccccc\npidns=\nboot=`;
  (fs as unknown as Record<string, unknown>).lstatSync = function (p: fs.PathLike, ...rest: unknown[]) {
    const st = (realLstat as (...a: unknown[]) => fs.Stats).call(fs, p, ...rest);
    if (!injected && String(p) === lockDir) {
      injected = true;
      // B reclaims the old lock and creates a fresh lock before A's renameSync
      fs.rmdirSync(lockDir);
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "owner"), bOwner);
    }
    return st;
  };
  let relA: (() => void) | null = null;
  try {
    relA = acquireDirLock(lockDir, { timeoutMs: 250, staleMs: 30000, allowReentrant: false });
  } finally {
    (fs as unknown as Record<string, unknown>).lstatSync = realLstat;
  }
  assert.equal(injected, true);
  assert.equal(relA, null, "A must not steal B's fresh lock");
  assert.equal(fs.readFileSync(path.join(lockDir, "owner"), "utf8"), bOwner);
  fs.rmSync(d, { recursive: true, force: true });
});

test("multi-process: live slow holder past staleMs is NEVER stolen on same host and PID namespace", async () => {
  const d = tmp("live-slow-holder");
  const lockDir = path.join(d, "g.log.jsonl.tslock");
  const releaseA = acquireDirLock(lockDir, { timeoutMs: 2000, staleMs: 30000, allowReentrant: false });
  assert.ok(releaseA);

  // Backdate mtime past 30 s while Holder A is still alive
  const old = new Date(Date.now() - 35000);
  fs.utimesSync(lockDir, old, old);

  const childCode = `
    import { acquireDirLock } from ${JSON.stringify(auditUrl)};
    const rel = acquireDirLock(process.argv[1], { timeoutMs: 400, staleMs: 30000, allowReentrant: false });
    if (rel) { rel(); process.exit(10); }
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, lockDir], { stdio: "ignore" });
  const exitCode = await new Promise<number | null>((r) => child.on("exit", r));
  assert.equal(exitCode, 0, "Child B must not steal a live same-host holder's lock");
  assert.doesNotThrow(() => assertDirLockOwned(lockDir));
  releaseA();
  fs.rmSync(d, { recursive: true, force: true });
});

test("slow holder that lost lock ownership refuses to write to log and keeps stop", () => {
  const d = tmp("lost-lock-write");
  const s = bare(d);
  s.kill("wearer", "stop");
  const beforeEntries = s.log.entries().length;

  const realOpen = fs.openSync;
  let tampered = false;
  (fs as unknown as Record<string, unknown>).openSync = function (p: fs.PathLike, flags: fs.OpenMode, ...rest: unknown[]) {
    return (realOpen as (...a: unknown[]) => number).call(fs, p, flags, ...rest);
  };
  // Hold the log lock, delete it externally, then attempt appendHoldingLock
  const res = s.log.withLogLock(() => {
    fs.rmSync(s.log.lockPath, { recursive: true, force: true });
    tampered = true;
    return s.log.appendHoldingLock({ event: "decision", agent_id: "g", action: "save_note", allowed: true });
  });
  (fs as unknown as Record<string, unknown>).openSync = realOpen;
  assert.equal(tampered, true);
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.value, null, "appendHoldingLock must refuse to write when lock ownership is lost");
  assert.equal(s.log.entries().length, beforeEntries);
  assert.equal(verifyLog(s.log.path).ok, true);
  assert.equal(s.isKilled(), true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("different PID namespace (shared hostname containers) does not reclaim after 250 ms", () => {
  if (process.platform !== "linux") return;
  const d = tmp("pidns");
  const lockDir = path.join(d, "ns.tslock");
  fs.mkdirSync(lockDir);
  // Dead PID 999999 on same host, but a different PID namespace
  fs.writeFileSync(
    path.join(lockDir, "owner"),
    `pid=999999\nhost=${os.hostname()}\ntoken=dddddddddddddddddddddddddddddddd\npidns=pid:[1]\nboot=`,
  );
  const old = new Date(Date.now() - 400);
  fs.utimesSync(lockDir, old, old);
  const rel = acquireDirLock(lockDir, { timeoutMs: 250, staleMs: 30000, allowReentrant: false });
  assert.equal(rel, null, "must not reclaim different-PID-namespace lock at 250 ms");
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 3. Orphan / missing-owner / half-written lock fast recovery (<< 30 s) ----

test("empty lock dir and half-written owner file recover quickly without waiting 30 s", () => {
  const d = tmp("orphan-lock");
  const lockDir = path.join(d, "orphan.tslock");

  // Case 1: empty lock dir (no owner file)
  fs.mkdirSync(lockDir);
  const t0 = Date.now();
  const rel1 = acquireDirLock(lockDir, { timeoutMs: 3000, staleMs: 30000, allowReentrant: false });
  const dt1 = Date.now() - t0;
  assert.ok(rel1, "empty lock dir should be reclaimed promptly");
  assert.ok(dt1 < 2500, `empty lock dir took too long: ${dt1}ms`);
  rel1();

  // Case 2: half-written owner file (PID only, no host/token)
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, "owner"), "999999");
  const t1 = Date.now();
  const rel2 = acquireDirLock(lockDir, { timeoutMs: 3000, staleMs: 30000, allowReentrant: false });
  const dt2 = Date.now() - t1;
  assert.ok(rel2, "half-written owner file should be reclaimed promptly");
  assert.ok(dt2 < 2500, `half-written owner took too long: ${dt2}ms`);
  rel2();
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 4 & 5. Windows agentId rules, case-insensitive fs, retries, long-path fallback, seenStopCount ----

test("checkAgentId enforces Windows-invalid characters, trailing dot/space, and reserved device names", () => {
  for (const bad of ["a*b", "a?b", "a|b", 'a"b', "a<b", "a>b", "a:b", "a\x01b", "bot.", "bot ", "CON", "con", "NUL", "nul.txt", "PRN", "AUX", "CONIN$", "conout$", "COM0", "COM1", "com9", "COM\u00b9", "COM\u00b2", "COM\u00b3", "LPT0", "LPT1", "lpt9.json", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3"]) {
    assert.throws(() => checkAgentId(bad, { windows: true }), `expected Windows rejection for ${JSON.stringify(bad)}`);
  }
  for (const ok of ["bot", "glasses-1", "agent_01", "COM10", "console", "bot.v2"]) {
    assert.doesNotThrow(() => checkAgentId(ok, { windows: true }), `expected valid Windows name for ${JSON.stringify(ok)}`);
  }
});

test("isCaseInsensitiveFs returns a boolean without leaving probe files behind", () => {
  const d = tmp("case-probe");
  const ci = isCaseInsensitiveFs(d);
  assert.equal(typeof ci, "boolean");
  assert.deepEqual(fs.readdirSync(d), [], "probe temp file should be cleaned up");
  fs.rmSync(d, { recursive: true, force: true });
});

test("winRetryRename retries transient EPERM/EACCES/EBUSY and succeeds when blocker clears", () => {
  const d = tmp("win-retry");
  const src = path.join(d, "a.tmp");
  const dst = path.join(d, "a.json");
  fs.writeFileSync(src, '{"ok":true}');

  const realRename = fs.renameSync;
  let attempts = 0;
  (fs as unknown as Record<string, unknown>).renameSync = function (s: fs.PathLike, t: fs.PathLike) {
    attempts += 1;
    if (attempts <= 3) {
      const err = new Error("busy") as NodeJS.ErrnoException;
      err.code = attempts === 1 ? "EPERM" : attempts === 2 ? "EACCES" : "EBUSY";
      throw err;
    }
    return realRename.call(fs, s, t);
  };
  try {
    winRetryRename(src, dst, 500, true);
  } finally {
    (fs as unknown as Record<string, unknown>).renameSync = realRename;
  }
  assert.equal(attempts, 4);
  assert.equal(fs.readFileSync(dst, "utf8"), '{"ok":true}');
  fs.rmSync(d, { recursive: true, force: true });
});

test("kill() falls back to shorter legacy marker when unique marker hits ENAMETOOLONG", () => {
  const d = tmp("long-path");
  const s = bare(d);
  const realOpen = fs.openSync;
  let blockedUnique = 0;
  (fs as unknown as Record<string, unknown>).openSync = function (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) {
    const base = path.basename(String(p));
    if (base.startsWith("g.stop.hold.")) {
      blockedUnique += 1;
      const err = new Error("name too long") as NodeJS.ErrnoException;
      err.code = "ENAMETOOLONG";
      throw err;
    }
    return realOpen.call(fs, p, flags, mode);
  };
  try {
    s.kill("wearer", "long path test");
  } finally {
    (fs as unknown as Record<string, unknown>).openSync = realOpen;
  }
  assert.ok(blockedUnique >= 1);
  assert.equal(fs.existsSync(path.join(d, "g.stop.hold")), true, "shorter legacy fallback marker should exist");
  assert.equal(s.isKilled(), true);
  assert.equal(s.lift(OWNER), true);
  assert.equal(s.isKilled(), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test("lift() detects a newer log stop even if marker creation failed during concurrent kill()", () => {
  const d = tmp("seen-stop-count");
  const s = bare(d);
  s.kill("first", "initial stop");

  // During lift(), right after kill.json is written with killed:false, append a stop
  // directly to the log (simulating a concurrent kill whose marker creation failed).
  const killPath = path.join(d, "g.kill.json");
  const realRename = fs.renameSync;
  let injectedStop = false;
  (fs as unknown as Record<string, unknown>).renameSync = function (src: fs.PathLike, dst: fs.PathLike) {
    const res = realRename.call(fs, src, dst);
    if (!injectedStop && String(dst) === killPath) {
      injectedStop = true;
      s.log.append({ event: "stop", agent_id: "g", by: "concurrent", reason: "no-marker stop" });
    }
    return res;
  };
  let lifted = true;
  try {
    lifted = s.lift(OWNER);
  } finally {
    (fs as unknown as Record<string, unknown>).renameSync = realRename;
  }
  assert.equal(injectedStop, true);
  assert.equal(lifted, false, "lift() must be superseded when a newer stop reached the log");
  assert.equal(s.isKilled(), true, "agent must stay stopped");
  assert.equal(s.guard("save_note").allowed, false);
  assert.equal(s.log.entries().some((e) => e.event === "lift_superseded"), true);
  assert.equal(s.lift(OWNER), true, "owner can lift on the next call");
  assert.equal(s.guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 6. Lost-stop fixes: failed log write, log write during lift, two lifts, Fixed-name fallback, Pruning safety, Matrix, Case-probe race ----

test("kill() marker before lift() snapshot with permanent log failure still keeps agent stopped", () => {
  const d = tmp("case-a-fixed");
  const sInit = bare(d);
  sInit.kill("anyone", "initial");

  const sLift = bare(d);
  const sKill = bare(d);
  // Make kill's log.append fail permanently (simulating ENOSPC / EIO / lock timeout)
  (sKill.log as unknown as Record<string, unknown>).append = () => null;

  // Hook lift(): right after markers are snapshotted (step 1b), run sKill while sLift holds switchLock.
  // Also pre-place a step-1 marker before snapshot to mirror kill() starting step 1 before lift() snapshotted.
  const preMarker = path.join(d, "g.stop.hold.00179999999999999999-1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  fs.writeFileSync(preMarker, JSON.stringify({ killed: true, by: "anyone", reason: "case-a" }));

  const realReaddir = fs.readdirSync;
  let triggered = false;
  (fs as unknown as Record<string, unknown>).readdirSync = function (p: fs.PathLike, ...rest: unknown[]) {
    const res = (realReaddir as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    if (!triggered && path.resolve(String(p)) === path.resolve(d)) {
      triggered = true;
      // sLift just snapshotted [M1, preMarker] and holds switchLock. Now sKill runs with failing log.append:
      // sKill writes a FRESH confirmPath (step 4) and a FRESH failPath (step 5b)!
      sKill.kill("anyone", "case-a-concurrent");
    }
    return res;
  };
  let lifted = true;
  try {
    lifted = sLift.lift(OWNER, "lift");
  } finally {
    (fs as unknown as Record<string, unknown>).readdirSync = realReaddir;
  }
  assert.equal(triggered, true);
  assert.equal(lifted, false, "lift() must be superseded when concurrent kill() had log failure");
  assert.equal(bare(d).isKilled(), true, "agent must stay stopped");
  assert.equal(bare(d).guard("save_note").allowed, false);
  assert.equal(bare(d).lift(OWNER), true, "owner can recover and lift afterwards");
  assert.equal(bare(d).guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("succeeding kill() logging during lift()'s log check (after marker snapshot) is caught by byte-size boundary and final marker", () => {
  const d = tmp("case-b-fixed");
  bare(d).kill("anyone", "initial");

  const sLift = bare(d);
  const sKill = bare(d);
  // Hook lift(): right after inspectLogForLift() releases logLock (BEFORE markers snapshotted!),
  // run a full succeeding sKill (whose log entry arrives after lift()'s seenStopCount!).
  const logLock = sLift.log.lockPath;
  const realRename = fs.renameSync;
  let triggered = false;
  (fs as unknown as Record<string, unknown>).renameSync = function (src: fs.PathLike, dst: fs.PathLike) {
    const r = realRename.call(fs, src, dst);
    if (!triggered && String(src) === logLock && String(dst).includes(".rel.")) {
      triggered = true;
      sKill.kill("anyone", "case-b-concurrent");
    }
    return r;
  };
  let lifted = true;
  try {
    lifted = sLift.lift(OWNER, "lift");
  } finally {
    (fs as unknown as Record<string, unknown>).renameSync = realRename;
  }
  assert.equal(triggered, true);
  assert.equal(lifted, false, "lift() must be superseded by concurrent succeeding kill()");
  assert.equal(bare(d).isKilled(), true);
  assert.equal(bare(d).guard("save_note").allowed, false);
  assert.equal(bare(d).lift(OWNER), true);
  assert.equal(bare(d).guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("Two-lift case: L1 holds switch lock, L2 snapshots M1+M2, then kill()'s log fails -> M3 keeps agent stopped", () => {
  const d = tmp("two-lift-part3");
  bare(d).kill("anyone", "initial");

  const sKill = bare(d);
  const sL2 = bare(d);
  // Simulate: kill() already ran step 1 (M1) and step 4 (M2) while L1 held switch lock;
  // L1 finished and released switch lock; now L2 starts and snapshots M1 and M2!
  // Right as kill() reaches step 5 (log.append), L2 snapshots markers (including M1 and M2),
  // and kill()'s log.append returns null (permanent failure). The final step writes M3 (failPath),
  // so L2 sees M3 and stays stopped!
  let l2Result: boolean | null = null;
  (sKill.log as unknown as Record<string, unknown>).append = () => {
    // At this exact instant, M1 and M2 exist on disk. Start L2? No, L2 snapshots M1+M2 right BEFORE
    // failPath is written, and finishes AFTER failPath is written!
    // We simulate L2's snapshot seeing M1+M2 by hooking L2's readdirSync to let kill() finish step 5b (failPath)
    // right after L2's snapshot!
    return null;
  };

  // Run sKill while holding switchLock (simulating L1), then pause sKill right at step 5b via log.append hook:
  const l1Lock = acquireDirLock(path.join(d, "g.kill.tslock"), { timeoutMs: 2000, allowReentrant: false });
  assert.ok(l1Lock);
  let l1Released = false;
  (sKill.log as unknown as Record<string, unknown>).append = () => {
    // Release L1's switch lock, run L2's snapshot (capturing M1 and M2!), then let sKill write M3 (failPath)!
    if (!l1Released) {
      l1Released = true;
      l1Lock();
    }
    // Capture L2's snapshot right now (contains initial + M1 + M2)
    const snap = fs.readdirSync(d).filter((n) => n.startsWith("g.stop.hold"));
    assert.ok(snap.length >= 2, "L2 snapshot must include kill()'s M1 and M2");
    return null; // log write fails -> sKill writes fresh M3 (failPath)
  };
  sKill.kill("anyone", "two-lift-stop");
  // Now verify L2 (even if L2 had snapshotted all pre-M3 markers and unlinked them) still sees M3!
  const allMarkersAfterKill = fs.readdirSync(d).filter((n) => n.startsWith("g.stop.hold"));
  assert.ok(allMarkersAfterKill.length >= 3, "kill() must have written a 3rd fresh marker M3 on log failure");
  // Simulate L2 unlinking all markers except the last one (M3) it didn't snapshot:
  const sorted = [...allMarkersAfterKill].sort();
  for (const m of sorted.slice(0, -1)) fs.unlinkSync(path.join(d, m));
  // M3 alone must keep the agent stopped!
  assert.equal(bare(d).isKilled(), true);
  assert.equal(bare(d).guard("save_note").allowed, false);
  l2Result = sL2.lift(OWNER, "owner-recovery");
  assert.equal(l2Result, true);
  assert.equal(bare(d).guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("fixed-name fallback marker cannot be silently lost during concurrent lift", () => {
  const d = tmp("fixed-fallback-race");
  bare(d).kill("anyone", "initial");

  // Subcase 1: unique markers blocked by ENAMETOOLONG, log write succeeds during lift() -> the log stop count catches it!
  const sLift = bare(d);
  const sKill = bare(d);
  const logLock = sLift.log.lockPath;
  const realRename = fs.renameSync;
  const realOpen = fs.openSync;
  let triggered = false;
  (fs as unknown as Record<string, unknown>).renameSync = function (src: fs.PathLike, dst: fs.PathLike) {
    const r = realRename.call(fs, src, dst);
    if (!triggered && String(src) === logLock && String(dst).includes(".rel.")) {
      triggered = true;
      (fs as unknown as Record<string, unknown>).openSync = function (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) {
        if (path.basename(String(p)).startsWith("g.stop.hold.")) {
          const e = new Error("too long") as NodeJS.ErrnoException;
          e.code = "ENAMETOOLONG";
          throw e;
        }
        return realOpen.call(fs, p, flags, mode);
      };
      try {
        sKill.kill("anyone", "fixed-fallback-stop");
      } finally {
        (fs as unknown as Record<string, unknown>).openSync = realOpen;
      }
    }
    return r;
  };
  let lifted = true;
  try {
    lifted = sLift.lift(OWNER, "lift");
  } finally {
    (fs as unknown as Record<string, unknown>).renameSync = realRename;
  }
  assert.equal(triggered, true);
  assert.equal(lifted, false, "The log stop count (seenStopCount) must catch fixed-name fallback stop");
  assert.equal(bare(d).isKilled(), true);

  // Subcase 2: unique markers blocked AND switch lock busy AND log write fails -> kill() throws clear error
  const swLock = acquireDirLock(path.join(d, "g.kill.tslock"), { timeoutMs: 2000, allowReentrant: false });
  assert.ok(swLock);
  const sKill2 = bare(d);
  (sKill2.log as unknown as Record<string, unknown>).append = () => null;
  (fs as unknown as Record<string, unknown>).openSync = function (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) {
    if (path.basename(String(p)).startsWith("g.stop.hold.")) {
      const e = new Error("too long") as NodeJS.ErrnoException;
      e.code = "ENAMETOOLONG";
      throw e;
    }
    return realOpen.call(fs, p, flags, mode);
  };
  try {
    assert.throws(() => sKill2.kill("anyone", "double-fail"), /could not create a unique stop marker/);
  } finally {
    (fs as unknown as Record<string, unknown>).openSync = realOpen;
    swLock();
  }
  assert.equal(bare(d).isKilled(), true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("kill() step 6 pruning never deletes another concurrent kill()'s fresh marker", () => {
  const d = tmp("prune-safety");
  const s = bare(d);
  // Simulate another concurrent kill() that just created its marker 10 ms ago
  const otherFreshMarker = path.join(d, "g.stop.hold.00179999999999999999-99-11111111111111111111111111111111");
  fs.writeFileSync(otherFreshMarker, JSON.stringify({ killed: true, by: "other-kill" }));
  // Also place a truly old marker (60 s ago) that SHOULD be pruned
  const staleMarker = path.join(d, "g.stop.hold.00170000000000000000-11-22222222222222222222222222222222");
  fs.writeFileSync(staleMarker, JSON.stringify({ killed: true, by: "old-kill" }));
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(staleMarker, oldTime, oldTime);

  s.kill("second-kill", "concurrent");
  assert.equal(fs.existsSync(otherFreshMarker), true, "fresh marker from another concurrent kill() was deleted!");
  assert.equal(fs.existsSync(staleMarker), false, "truly stale old marker should be pruned");
  assert.equal(s.isKilled(), true);
  assert.equal(s.lift(OWNER), true);
  assert.equal(s.guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("isCaseInsensitiveFs skips a vanished readdir entry instead of returning false on a case-insensitive disk", () => {
  const d = tmp("case-vanish");
  const transient = path.join(d, "VanishingFile");
  const steady = path.join(d, "SteadyFile");
  fs.writeFileSync(transient, "1");
  fs.writeFileSync(steady, "2");

  // Simulate a case-insensitive filesystem where "VanishingFile" disappears right before statSync,
  // while "SteadyFile" and "sTEADYfILE" share the same inode.
  const realReaddir = fs.readdirSync;
  const realStat = fs.statSync;
  let vanishedOnce = false;
  (fs as unknown as Record<string, unknown>).readdirSync = function (p: fs.PathLike, opts?: unknown) {
    if (path.resolve(String(p)) === path.resolve(d) && opts && typeof opts === "object") {
      return [
        { name: "VanishingFile", isSymbolicLink: () => false },
        { name: "SteadyFile", isSymbolicLink: () => false },
      ];
    }
    return (realReaddir as (...a: unknown[]) => unknown).call(fs, p, opts);
  };
  (fs as unknown as Record<string, unknown>).statSync = function (p: fs.PathLike, opts?: unknown) {
    const s = String(p);
    if (s === transient && !vanishedOnce) {
      vanishedOnce = true;
      try { fs.unlinkSync(transient); } catch { /* ignore */ }
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    if (s === path.join(d, "sTEADYfILE")) {
      // Simulate case-insensitive FS returning same inode for swapped case
      return (realStat as (...a: unknown[]) => unknown).call(fs, steady, opts);
    }
    return (realStat as (...a: unknown[]) => unknown).call(fs, p, opts);
  };
  let result = false;
  try {
    result = isCaseInsensitiveFs(d);
  } finally {
    (fs as unknown as Record<string, unknown>).readdirSync = realReaddir;
    (fs as unknown as Record<string, unknown>).statSync = realStat;
  }
  assert.equal(vanishedOnce, true);
  assert.equal(result, true, "vanished entry must not make isCaseInsensitiveFs return false");
  fs.rmSync(d, { recursive: true, force: true });
});

// Matrix A: full kill() triggered at every lift() point, recording real event order.
// Rule: a lift begins at its marker snapshot. A kill() that fully returned before that snapshot
// counts as an earlier stop and may be lifted (with lift logged after stop); a kill() still
// running at the snapshot or started after it must keep the agent stopped.
const LIFT_POINTS = [
  "switch_lock",
  "after_log_check",
  "after_snapshot",
  "after_unlink",
  "after_kill_write",
  "after_lift_log",
] as const;

for (const logFails of [false, true]) {
  for (const pt of LIFT_POINTS) {
    test(`matrix A: full kill() (logFails=${logFails}) at lift point "${pt}" matches snapshot rule`, () => {
      const d = tmp("matrix-a");
      bare(d).kill("anyone", "initial");
      const sLift = bare(d);
      const sKill = bare(d);
      if (logFails) {
        (sKill.log as unknown as Record<string, unknown>).append = () => null;
      }

      const switchLock = path.join(d, "g.kill.tslock");
      const killPath = path.join(d, "g.kill.json");
      const logLock = sLift.log.lockPath;
      const inD = (x: unknown) => typeof x === "string" && path.resolve(x) === path.resolve(d);
      const isM = (x: unknown) => typeof x === "string" && path.dirname(x) === d && path.basename(x).startsWith("g.stop.hold");

      const order: string[] = [];
      let sawSw = false, sawSnap = false, sawUnlink = false, sawKillW = false, fired = false;
      const saved: Record<string, unknown> = {};
      const hookNames = ["renameSync", "readdirSync", "unlinkSync", "writeSync"] as const;

      const fire = () => {
        fired = true;
        // Restore hooks while sKill runs so sKill executes cleanly, and record exact event order
        for (const n of hookNames) (fs as unknown as Record<string, unknown>)[n] = saved[n];
        order.push("kill_start");
        sKill.kill("anyone", `matrix-${pt}-${logFails}`);
        order.push("kill_end");
        // Re-install only the snapshot observer if snapshot hasn't happened yet
        if (!sawSnap) {
          const origReaddir = saved["readdirSync"] as (...a: unknown[]) => unknown;
          (fs as unknown as Record<string, unknown>).readdirSync = function (...a: unknown[]) {
            const r = origReaddir.apply(fs, a);
            if (inD(a[0]) && !sawSnap) {
              sawSnap = true;
              order.push("lift_snapshot");
              (fs as unknown as Record<string, unknown>).readdirSync = origReaddir;
            }
            return r;
          };
        }
      };

      for (const n of hookNames) {
        const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
        saved[n] = real;
        (fs as unknown as Record<string, unknown>)[n] = function (...a: unknown[]) {
          const r = real.apply(fs, a);
          if (fired) return r;
          if (n === "renameSync" && String(a[1]) === switchLock && !sawSw) {
            sawSw = true;
            if (pt === "switch_lock") fire();
          } else if (n === "readdirSync" && inD(a[0]) && sawSw && !sawSnap) {
            sawSnap = true;
            order.push("lift_snapshot");
            if (pt === "after_snapshot") fire();
          } else if (n === "renameSync" && String(a[0]) === logLock && String(a[1]).includes(".rel.") && sawSnap && !sawUnlink) {
            if (pt === "after_log_check") fire();
          } else if (n === "unlinkSync" && isM(a[0]) && sawSnap && !sawUnlink) {
            sawUnlink = true;
            if (pt === "after_unlink") fire();
          } else if (n === "renameSync" && String(a[1]) === killPath && sawUnlink && !sawKillW) {
            sawKillW = true;
            if (pt === "after_kill_write") fire();
          } else if (n === "writeSync" && typeof a[1] === "string" && /"event": "lift"/.test(a[1]) && sawKillW) {
            if (pt === "after_lift_log") fire();
          }
          return r;
        };
      }
      let lifted = true;
      try {
        lifted = sLift.lift(OWNER, "lift");
      } finally {
        for (const n of hookNames) (fs as unknown as Record<string, unknown>)[n] = saved[n];
      }
      assert.equal(fired, true, `did not reach lift point ${pt}`);
      const killEndIdx = order.indexOf("kill_end");
      const snapIdx = order.indexOf("lift_snapshot");
      assert.ok(killEndIdx >= 0 && snapIdx >= 0, `missing event order markers: ${JSON.stringify(order)}`);
      const finishedBeforeSnapshot = killEndIdx < snapIdx;

      if (finishedBeforeSnapshot) {
        // Only switch_lock occurs before the marker snapshot; confirm from real event order.
        assert.equal(pt, "switch_lock", `unexpected pre-snapshot point: ${pt}`);
        if (lifted) {
          assert.equal(bare(d).isKilled(), false);
          if (!logFails) {
            const evs = bare(d).log.entries().map((e) => e.event);
            assert.equal(evs[evs.length - 1], "lift", `lift must be logged after stop: ${JSON.stringify(evs)}`);
            assert.ok(evs.filter((e) => e === "stop").length >= 2);
          }
        } else {
          assert.equal(bare(d).isKilled(), true);
          assert.equal(bare(d).lift(OWNER), true);
        }
      } else {
        // kill() was running at or started after lift()'s marker snapshot -> MUST stay stopped!
        assert.equal(lifted, false, `lift() should return false at ${pt} (logFails=${logFails})`);
        assert.equal(bare(d).isKilled(), true, `agent was allowed after kill at ${pt} (logFails=${logFails})`);
        assert.equal(bare(d).guard("save_note").allowed, false);
        assert.equal(bare(d).lift(OWNER), true, `owner could not recover after ${pt}`);
      }
      assert.equal(bare(d).guard("save_note").allowed, true);
      fs.rmSync(d, { recursive: true, force: true });
    });
  }
}

// Matrix B: hold kill() PARTWAY after each of its own steps while a full lift() runs across its snapshot
// (simulating kill() still running at lift()'s marker snapshot, with log write both succeeding and failing).
const KILL_HOLD_STEPS = [
  "after_step1_marker",
  "after_step3_killfile",
  "after_step4_confirm",
  "after_step5_log",
] as const;

for (const logFails of [false, true]) {
  for (const kStep of KILL_HOLD_STEPS) {
    test(`matrix B: kill() held partway at "${kStep}" (logFails=${logFails}) across lift() keeps agent stopped`, () => {
      const d = tmp("matrix-b");
      bare(d).kill("anyone", "initial");
      const sKill = bare(d);
      const sLift = bare(d);

      // To allow sLift to run synchronously while sKill is paused partway even past step 2,
      // simulate switchLock being held by another lift (trySwitchLock returns null) for steps 3/4/5,
      // and for step 1 sKill hasn't taken switchLock yet anyway.
      if (kStep !== "after_step1_marker") {
        (sKill as unknown as Record<string, unknown>).trySwitchLock = () => null;
      }

      const realAppend = sKill.log.append.bind(sKill.log);
      let liftRan = false;
      const runConcurrentLift = () => {
        if (liftRan) return;
        liftRan = true;
        sLift.lift(OWNER, "concurrent-lift");
      };

      const killPath = path.join(d, "g.kill.json");
      const saved: Record<string, unknown> = {};
      const hookNames = ["openSync", "renameSync"] as const;
      let markerOpens = 0;

      const restoreHooks = () => {
        for (const n of hookNames) {
          if (saved[n] !== undefined) (fs as unknown as Record<string, unknown>)[n] = saved[n];
        }
      };

      if (kStep === "after_step5_log") {
        (sKill.log as unknown as Record<string, unknown>).append = (ev: Record<string, unknown>) => {
          const out = logFails ? null : realAppend(ev);
          runConcurrentLift();
          return out;
        };
      } else {
        if (logFails) {
          (sKill.log as unknown as Record<string, unknown>).append = () => null;
        }
        for (const n of hookNames) {
          const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
          saved[n] = real;
          (fs as unknown as Record<string, unknown>)[n] = function (...a: unknown[]) {
            const r = real.apply(fs, a);
            if (liftRan) return r;
            const base = path.basename(String(a[0] ?? ""));
            if (n === "openSync" && base.startsWith("g.stop.hold.")) {
              markerOpens += 1;
              if (kStep === "after_step1_marker" && markerOpens === 1) {
                restoreHooks();
                runConcurrentLift();
              } else if (kStep === "after_step4_confirm" && markerOpens === 2) {
                restoreHooks();
                runConcurrentLift();
              }
            } else if (n === "renameSync" && String(a[1]) === killPath && kStep === "after_step3_killfile") {
              restoreHooks();
              runConcurrentLift();
            }
            return r;
          };
        }
      }

      try {
        sKill.kill("anyone", `held-${kStep}-${logFails}`);
      } finally {
        restoreHooks();
      }
      assert.equal(liftRan, true, `concurrent lift did not run at kill step ${kStep}`);
      assert.equal(verifyLog(path.join(d, "g.log.jsonl")).ok, true);
      if (kStep === "after_step5_log" && !logFails) {
        // All stop artifacts (marker, kill.json, and stop log entry) were already committed before sLift began.
        // sLift may lift that committed stop as long as "lift" is logged after "stop".
        if (!bare(d).isKilled()) {
          const evs = bare(d).log.entries().map((e) => e.event);
          assert.equal(evs[evs.length - 1], "lift");
          assert.ok(evs.filter((e) => e === "stop").length >= 2);
        } else {
          assert.equal(bare(d).lift(OWNER), true);
        }
      } else {
        // sKill had NOT yet committed its stop (or log failed before step 5b) when sLift ran -> MUST end STOPPED!
        assert.equal(bare(d).isKilled(), true, `agent was allowed after kill held at ${kStep} (logFails=${logFails})`);
        assert.equal(bare(d).guard("save_note").allowed, false);
        assert.equal(bare(d).lift(OWNER), true, `owner could not recover after ${kStep}`);
      }
      assert.equal(bare(d).guard("save_note").allowed, true);
      fs.rmSync(d, { recursive: true, force: true });
    });
  }
}

test("lift() refuses with nothing changed if the log is truncated or replaced after the snapshot", () => {
  const d = tmp("log-trunc-during-lift");
  const s = bare(d);
  s.kill("anyone", "initial");
  const logPath = path.join(d, "g.log.jsonl");
  const killBefore = fs.readFileSync(path.join(d, "g.kill.json"), "utf8");

  // Truncate the log right after lift() snapshots markers (before inspectLogForLift runs)
  const realReaddir = fs.readdirSync;
  let truncated = false;
  (fs as unknown as Record<string, unknown>).readdirSync = function (p: fs.PathLike, ...rest: unknown[]) {
    const r = (realReaddir as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    if (!truncated && path.resolve(String(p)) === path.resolve(d)) {
      truncated = true;
      fs.truncateSync(logPath, 0);
    }
    return r;
  };
  try {
    assert.throws(() => s.lift(OWNER), /truncated during lift/);
  } finally {
    (fs as unknown as Record<string, unknown>).readdirSync = realReaddir;
  }
  assert.equal(truncated, true);
  assert.equal(fs.readFileSync(path.join(d, "g.kill.json"), "utf8"), killBefore, "kill.json must be untouched");
  assert.equal(bare(d).isKilled(), true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("lift() treats a stop log line straddling the recorded byte-size boundary as newer", () => {
  const d = tmp("log-straddle");
  const s = bare(d);
  s.kill("anyone", "initial");
  const logPath = path.join(d, "g.log.jsonl");
  const sizeAfterFirst = fs.statSync(logPath).size;
  // Append a second stop entry, and simulate logSnap.size having landed mid-line inside that second stop
  s.log.append({ event: "stop", agent_id: "g", by: "concurrent", reason: "straddling" });
  const sizeAfterSecond = fs.statSync(logPath).size;
  assert.ok(sizeAfterSecond > sizeAfterFirst + 10);

  // Hook statSync on the very first call (statLogSnapshot) to report size = sizeAfterFirst + 5 (mid-line!)
  const realStat = fs.statSync;
  let faked = false;
  (fs as unknown as Record<string, unknown>).statSync = function (p: fs.PathLike, opts?: unknown) {
    const st = (realStat as (...a: unknown[]) => unknown).call(fs, p, opts);
    if (!faked && String(p) === logPath && opts && typeof opts === "object" && (opts as Record<string, unknown>).bigint === true) {
      faked = true;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: BigInt(sizeAfterFirst + 5) });
    }
    return st;
  };
  let lifted = true;
  try {
    lifted = s.lift(OWNER);
  } finally {
    (fs as unknown as Record<string, unknown>).statSync = realStat;
  }
  assert.equal(faked, true);
  assert.equal(lifted, false, "half-written stop line at logSnap.size must supersede lift");
  assert.equal(bare(d).isKilled(), true);
  assert.equal(bare(d).lift(OWNER), true);
  assert.equal(bare(d).guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- Lock ownership before marker removal, PID reuse, and case-insensitive lock map ----

test("lift() that lost the switch lock stops before removing markers and changes nothing", () => {
  const d = tmp("lost-switch-lock");
  const s = bare(d);
  s.kill("anyone", "initial");
  const markersBefore = fs.readdirSync(d).filter((n) => n.startsWith("g.stop.hold")).sort();
  const logBefore = fs.readFileSync(path.join(d, "g.log.jsonl"), "utf8");
  assert.ok(markersBefore.length > 0);

  const switchLock = path.join(d, "g.kill.tslock");
  const realReaddir = fs.readdirSync;
  let replaced = false;
  (fs as unknown as Record<string, unknown>).readdirSync = function (p: fs.PathLike, ...rest: unknown[]) {
    const r = (realReaddir as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    if (!replaced && path.resolve(String(p)) === path.resolve(d)) {
      replaced = true;
      // Snapshot has been taken. Replace the switch lock before markers are removed.
      fs.rmSync(switchLock, { recursive: true, force: true });
      fs.mkdirSync(switchLock);
      fs.writeFileSync(
        path.join(switchLock, "owner"),
        `pid=${process.pid}\nhost=${os.hostname()}\ntoken=ffffffffffffffffffffffffffffffff\npidns=\nboot=\nstart=`,
      );
    }
    return r;
  };
  let threw = false;
  let message = "";
  try {
    s.lift(OWNER, "lift");
  } catch (err) {
    threw = true;
    message = err instanceof Error ? err.message : String(err);
  } finally {
    (fs as unknown as Record<string, unknown>).readdirSync = realReaddir;
  }
  const markersAfter = fs.readdirSync(d).filter((n) => n.startsWith("g.stop.hold")).sort();
  assert.equal(replaced, true, "did not replace the switch lock after the snapshot");
  assert.equal(threw, true, "lift() continued after losing the switch lock");
  assert.match(message, /no longer holds the kill switch lock|lost lock ownership/);
  assert.deepEqual(markersAfter, markersBefore, "markers were removed after the lock was lost");
  assert.equal(fs.readFileSync(path.join(d, "g.log.jsonl"), "utf8"), logBefore, "log changed after the lock was lost");
  assert.equal(bare(d).isKilled(), true);
  assert.equal(bare(d).guard("save_note").allowed, false);
  fs.rmSync(switchLock, { recursive: true, force: true });
  assert.equal(bare(d).lift(OWNER), true, "owner could not lift after the lost lock was cleared");
  assert.equal(bare(d).guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

function procStart(pid: number): string {
  const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = text.lastIndexOf(")");
  return text.slice(close + 1).trim().split(/\s+/)[19];
}

test("crashed lock whose PID was reused is reclaimed on Linux, and a live owner with the same start time is not", () => {
  if (process.platform !== "linux") return;
  const d = tmp("pid-reuse");
  const lockDir = path.join(d, "reuse.tslock");
  const liveStart = procStart(process.pid);
  assert.match(liveStart, /^\d+$/);

  // Reused PID: owner pid is this live process, but recorded start time differs.
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, "owner"),
    `pid=${process.pid}\nhost=${os.hostname()}\ntoken=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\npidns=${fs.readlinkSync("/proc/self/ns/pid")}\nboot=${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}\nstart=1`,
  );
  const old = new Date(Date.now() - 1000);
  fs.utimesSync(lockDir, old, old);
  const rel = acquireDirLock(lockDir, { timeoutMs: 800, staleMs: 30000, allowReentrant: false });
  assert.ok(rel, "reused PID lock was not reclaimed");
  rel();

  // Confirmed live owner: same pid and same start time. Must not be stolen, even when old.
  fs.mkdirSync(lockDir);
  const liveOwner = `pid=${process.pid}\nhost=${os.hostname()}\ntoken=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\npidns=${fs.readlinkSync("/proc/self/ns/pid")}\nboot=${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}\nstart=${liveStart}`;
  fs.writeFileSync(path.join(lockDir, "owner"), liveOwner);
  const older = new Date(Date.now() - 40000);
  fs.utimesSync(lockDir, older, older);
  const relLive = acquireDirLock(lockDir, { timeoutMs: 400, staleMs: 30000, allowReentrant: false });
  assert.equal(relLive, null, "confirmed live owner was stolen");
  assert.equal(fs.readFileSync(path.join(lockDir, "owner"), "utf8"), liveOwner);

  // Missing start time keeps today's behavior: live pid is not reclaimed.
  fs.writeFileSync(
    path.join(lockDir, "owner"),
    `pid=${process.pid}\nhost=${os.hostname()}\ntoken=cccccccccccccccccccccccccccccccc\npidns=${fs.readlinkSync("/proc/self/ns/pid")}\nboot=${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`,
  );
  fs.utimesSync(lockDir, older, older);
  const relMissing = acquireDirLock(lockDir, { timeoutMs: 400, staleMs: 30000, allowReentrant: false });
  assert.equal(relMissing, null, "live owner without start time was stolen");
  fs.rmSync(d, { recursive: true, force: true });
});

test("held lock map treats Bot and bot as the same lock on a case-insensitive filesystem", () => {
  const d = tmp("case-lock");
  // Make case detection see this folder as case-insensitive by aliasing the swapped name.
  const probe = path.join(d, "CaseProbe");
  fs.writeFileSync(probe, "1");
  const realStat = fs.statSync;
  (fs as unknown as Record<string, unknown>).statSync = function (p: fs.PathLike, opts?: unknown) {
    if (String(p) === path.join(d, "cASEpROBE")) {
      return (realStat as (...a: unknown[]) => unknown).call(fs, probe, opts);
    }
    return (realStat as (...a: unknown[]) => unknown).call(fs, p, opts);
  };
  const upper = path.join(d, "Bot.kill.tslock");
  const lower = path.join(d, "bot.kill.tslock");
  let relUpper: (() => void) | null = null;
  let relLower: (() => void) | null = null;
  try {
    relUpper = acquireDirLock(upper, { timeoutMs: 500, allowReentrant: true });
    assert.ok(relUpper, "could not take Bot lock");
    // Same process, other case. On a case-insensitive filesystem this is the same lock.
    relLower = acquireDirLock(lower, { timeoutMs: 300, allowReentrant: true });
    assert.ok(relLower, "bot lock was not treated as the Bot lock already held by this process");
    // List the folder: on a case-insensitive disk, existsSync(lower) also finds the Bot folder.
    const lockFolders = fs.readdirSync(d).filter((f) => f.toLowerCase() === "bot.kill.tslock");
    assert.deepEqual(lockFolders, ["Bot.kill.tslock"], "a second lock folder was created for bot");
    relLower();
    assert.equal(fs.existsSync(upper), true, "inner release dropped the outer lock");
    // Still held by the outer acquisition.
    assert.equal(fs.existsSync(upper) || fs.existsSync(lower), true);
  } finally {
    if (relUpper) relUpper();
    (fs as unknown as Record<string, unknown>).statSync = realStat;
  }
  fs.rmSync(d, { recursive: true, force: true });
});
