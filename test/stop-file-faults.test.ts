/**
 * Stop file safety and fault-injection tests (matching Python stop-authority 0.2.5):
 * - Cross-agent name collisions & strict marker/temp matching
 * - Directory marker refusal before changing any state
 * - Symlinks, dangling symlinks, FIFOs, and unreadable valid markers
 * - Never allowed at any moment during lift() before the lift log entry is written
 * - Final log write failure rollback & recovery
 * - Read-only state directory: no false lift
 * - Fault injection at every file operation in kill() and lift()
 * - Invalid agentId refusal
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { StopAuthority, verifyLog } from "../src/index.js";

const OWNER = "Jordan Lee";
const HOLD_ID_RE = /^\d+-\d+-[0-9a-f]{32}$/;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "stop-file-faults-"));
}
function bare(dir: string, id = "g"): StopAuthority {
  return new StopAuthority(id, { stopOwner: OWNER, allow: ["save_note"], stateDir: dir });
}
const logFile = (dir: string, id = "g") => path.join(dir, `${id}.log.jsonl`);
const killFile = (dir: string, id = "g") => path.join(dir, `${id}.kill.json`);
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

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

// ---- 1. Agent ID validation ----
test("invalid agentId values are refused", () => {
  const d = tmp();
  for (const bad of ["", "   ", "../escape", "a/b", "a\\b", "a\0b", ".", "..", "..foo"]) {
    assert.throws(() => bare(d, bad), /agent_id/);
  }
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 2. Name collisions: cross-agent isolation ----
for (const otherId of ["bot.stop.hold.x", "bot.stop.hold.123", "bot.stop.hold.1-2-deadbeef", "bot2", "bot.x", "Bot"]) {
  test(`cross-agent isolation: bot never sees or deletes files of ${otherId}`, () => {
    const d = tmp();
    if (otherId.toLowerCase() === "bot") {
      fs.writeFileSync(path.join(d, "CaseProbe"), "1");
      const caseInsensitive = fs.existsSync(path.join(d, "caseprobe"));
      fs.unlinkSync(path.join(d, "CaseProbe"));
      if (caseInsensitive) {
        // Documented: here Bot and bot are one stop state, so a stop on either stops both.
        const lower = bare(d, "bot");
        const upper = bare(d, otherId);
        lower.guard("save_note");
        upper.kill("x");
        assert.equal(lower.isKilled(), true);
        assert.equal(lower.guard("save_note").allowed, false);
        fs.rmSync(d, { recursive: true, force: true });
        return;
      }
    }
    const bot = bare(d, "bot");
    const other = bare(d, otherId);
    bot.guard("save_note");
    other.kill("x");
    const otherFilesBefore = fs.readdirSync(d).filter((f) => f.startsWith(otherId + ".")).sort();
    assert.ok(otherFilesBefore.length >= 2);
    // bot must NOT see other's files as its own markers
    assert.equal(bot.isKilled(), false, `bot falsely stopped by ${otherId}`);
    assert.equal(bot.guard("save_note").allowed, true);
    // bot stop & lift must NEVER delete other's files
    bot.kill("y");
    assert.equal(bot.lift(OWNER), true);
    assert.equal(bot.isKilled(), false);
    assert.equal(other.isKilled(), true, `${otherId} was cleared by bot lift`);
    for (const f of otherFilesBefore) {
      assert.equal(fs.existsSync(path.join(d, f)), true, `bot lift deleted ${f}`);
    }
    fs.rmSync(d, { recursive: true, force: true });
  });
}

test("marker matcher accepts only exact legacy and valid ns-pid-32hex suffixes", () => {
  const d = tmp();
  const s = bare(d, "bot");
  s.guard("save_note");
  const junk = [
    "bot.stop.hold.x",
    "bot.stop.hold.12345",
    "bot.stop.hold.1-2-not32hex",
    "bot.stop.hold.1-2-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", // uppercase hex
    "bot.stop.hold.1-2-0123456789abcdef0123456789abcdef.extra",
    "bot.stop.hold.x.kill.json",
  ];
  for (const name of junk) fs.writeFileSync(path.join(d, name), "keep");
  assert.equal(s.isKilled(), false, "junk file falsely triggered stop");
  s.kill("owner");
  assert.equal(s.lift(OWNER), true);
  assert.equal(s.isKilled(), false);
  for (const name of junk) {
    assert.equal(fs.existsSync(path.join(d, name)), true, `lift deleted non-marker file ${name}`);
  }
  // Exact legacy marker IS honored and removed
  fs.writeFileSync(path.join(d, "bot.stop.hold"), "legacy");
  assert.equal(s.isKilled(), true);
  assert.equal(s.lift(OWNER), true);
  assert.equal(fs.existsSync(path.join(d, "bot.stop.hold")), false);
  // Valid ns-pid-32hex marker IS honored and removed
  const valid = "bot.stop.hold.00170000000000000000-42-0123456789abcdef0123456789abcdef";
  fs.writeFileSync(path.join(d, valid), JSON.stringify({ killed: true }));
  assert.equal(s.isKilled(), true);
  assert.equal(s.lift(OWNER), true);
  assert.equal(fs.existsSync(path.join(d, valid)), false);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 3. Stale temp cleanup isolation ----
test("stale temp cleanup deletes only old regular .<agent>.kill.<dotfree>.tmp files", () => {
  const d = tmp();
  const s = bare(d, "bot");
  const oldTime = new Date(Date.now() - 120_000);
  // Should be deleted: old regular matching temp
  const staleOwn = path.join(d, ".bot.kill.1234_abcdef123456.tmp");
  fs.writeFileSync(staleOwn, "stale");
  fs.utimesSync(staleOwn, oldTime, oldTime);
  // Should NOT be deleted: fresh matching temp
  const freshOwn = path.join(d, ".bot.kill.9999_abcdef123456.tmp");
  fs.writeFileSync(freshOwn, "fresh");
  // Should NOT be deleted: dotted rand (another agent or non-matching)
  const dotted = path.join(d, ".bot.kill.other.123.tmp");
  fs.writeFileSync(dotted, "keep");
  fs.utimesSync(dotted, oldTime, oldTime);
  // Should NOT be deleted: another agent's temp
  const otherTemp = path.join(d, ".bot2.kill.1234_abcdef.tmp");
  fs.writeFileSync(otherTemp, "keep");
  fs.utimesSync(otherTemp, oldTime, oldTime);
  // Should NOT be deleted: directory with matching name
  const dirTemp = path.join(d, ".bot.kill.dir_temp.tmp");
  fs.mkdirSync(dirTemp);
  fs.utimesSync(dirTemp, oldTime, oldTime);
  // Should NOT be deleted: symlink with matching name
  const target = path.join(d, "real-target.txt");
  fs.writeFileSync(target, "important");
  const symTemp = path.join(d, ".bot.kill.sym_temp.tmp");
  let hasSymTemp = true;
  try {
    fs.symlinkSync(target, symTemp);
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") hasSymTemp = false;
    else throw err;
  }
  // Trigger writeKillFile -> cleanupStaleTemps
  s.kill("owner");
  assert.equal(fs.existsSync(staleOwn), false, "stale own temp was not cleaned up");
  assert.equal(fs.existsSync(freshOwn), true, "fresh own temp was deleted");
  assert.equal(fs.existsSync(dotted), true, "dotted temp was deleted");
  assert.equal(fs.existsSync(otherTemp), true, "other agent temp was deleted");
  assert.equal(fs.existsSync(dirTemp), true, "directory temp was deleted");
  if (hasSymTemp) assert.equal(fs.existsSync(symTemp), true, "symlink temp was deleted");
  assert.equal(fs.existsSync(target), true, "symlink target was deleted");
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 4. Directory marker refusal & recovery ----
for (const markerName of ["g.stop.hold", "g.stop.hold.00170000000000000000-42-0123456789abcdef0123456789abcdef"]) {
  test(`directory marker (${markerName}) fails closed, refuses lift with EISDIR before changing anything, and recovers`, () => {
    const d = tmp();
    const s = bare(d);
    s.kill("first");
    const dirMarker = path.join(d, markerName);
    fs.mkdirSync(dirMarker);
    const killBefore = fs.readFileSync(killFile(d), "utf8");
    const logCountBefore = entries(d).length;
    const markersBefore = markers(d);
    assert.throws(() => s.lift(OWNER), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as NodeJS.ErrnoException).code, "EISDIR");
      assert.match(err.message, /directory/i);
      return true;
    });
    // Nothing was changed: kill file, log, and markers untouched
    assert.equal(fs.readFileSync(killFile(d), "utf8"), killBefore);
    assert.equal(entries(d).length, logCountBefore);
    assert.equal(entries(d).some((e) => e.event === "lift"), false, "false lift written to log!");
    assert.deepEqual(markers(d), markersBefore);
    assert.equal(s.isKilled(), true);
    // Recover by removing the directory marker
    fs.rmdirSync(dirMarker);
    assert.equal(s.lift(OWNER), true);
    assert.equal(s.isKilled(), false);
    assert.equal(verifyLog(logFile(d)).ok, true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 5. Symlink, dangling symlink, FIFO, and unreadable valid markers ----
test("symlink, dangling symlink, FIFO, and unreadable valid markers fail closed without blocking and can be lifted", () => {
  const d = tmp();
  const s = bare(d);
  s.guard("save_note");
  // Dangling symlink marker
  const sym = path.join(d, "g.stop.hold.00170000000000000001-1-00000000000000000000000000000001");
  let hasSym = true;
  try {
    fs.symlinkSync(path.join(d, "does-not-exist"), sym);
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") hasSym = false;
    else throw err;
  }
  if (hasSym) {
    assert.equal(s.isKilled(), true);
    assert.equal(s.lift(OWNER), true);
    assert.equal(s.isKilled(), false);
  }
  // FIFO marker (must never block open/read in restoreKillFileFromMarkers)
  const fifo = path.join(d, "g.stop.hold.00170000000000000002-1-00000000000000000000000000000002");
  // Windows has no FIFO files in a normal folder; Git's mkfifo there does not make one.
  const hasFifo = process.platform !== "win32" && spawnSync("mkfifo", [fifo]).status === 0;
  if (hasFifo) {
    assert.equal(s.isKilled(), true);
    assert.equal(s.lift(OWNER), true);
    assert.equal(s.isKilled(), false);
    assert.equal(fs.existsSync(fifo), false);
  }
  // Unreadable regular marker (chmod 000)
  if (!isRoot) {
    const un = path.join(d, "g.stop.hold.00170000000000000003-1-00000000000000000000000000000003");
    fs.writeFileSync(un, "secret");
    fs.chmodSync(un, 0o000);
    assert.equal(s.isKilled(), true);
    assert.equal(s.lift(OWNER), true);
    assert.equal(s.isKilled(), false);
    assert.equal(fs.existsSync(un), false);
  }
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 6. Never allowed at any moment during lift() before the lift log entry is written ----
for (const setup of ["stopped", "kill file deleted", "kill file and log deleted", "plain marker"]) {
  test(`never allowed at any moment during lift() before lift is logged (${setup})`, () => {
    const d = tmp();
    bare(d).kill("first");
    if (setup === "plain marker") {
      for (const m of markers(d)) fs.renameSync(path.join(d, m), path.join(d, "g.stop.hold"));
    }
    if (setup.includes("kill file")) fs.unlinkSync(killFile(d));
    if (setup.includes("log deleted")) fs.unlinkSync(logFile(d));
    const FS_FUNCS = ["readdirSync", "renameSync", "unlinkSync", "openSync", "mkdirSync", "rmdirSync", "writeSync"] as const;
    const saved: Record<string, unknown> = {};
    let inside = false;
    let liftLogged = false;
    let allowedBeforeCommit = 0;
    let checks = 0;
    const check = () => {
      if (inside || liftLogged) return;
      checks++;
      inside = true;
      try {
        const probe = new StopAuthority("g", { stopOwner: OWNER, allow: ["save_note"], stateDir: d });
        if (!probe.isKilled()) allowedBeforeCommit++;
      } finally {
        inside = false;
      }
    };
    for (const n of FS_FUNCS) {
      const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
      saved[n] = real;
      (fs as unknown as Record<string, unknown>)[n] = function (...args: unknown[]) {
        check();
        const r = real.apply(fs, args);
        if (n === "writeSync" && typeof args[1] === "string" && /"event": "lift"/.test(args[1] as string)) {
          liftLogged = true;
        }
        check();
        return r;
      };
    }
    try {
      assert.equal(bare(d).lift(OWNER), true);
    } finally {
      for (const n of FS_FUNCS) (fs as unknown as Record<string, unknown>)[n] = saved[n];
    }
    assert.ok(checks > 5, "too few observer checks: " + checks);
    assert.equal(liftLogged, true, "did not observe lift log write");
    assert.equal(allowedBeforeCommit, 0, `agent appeared allowed ${allowedBeforeCommit} times before lift was logged!`);
    assert.equal(bare(d).guard("save_note").allowed, true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 7. Read-only state dir: failed lift writes NO false lift ----
test("read-only state dir: failed lift writes no false lift and keeps agent stopped", { skip: isRoot ? "root ignores permissions" : process.platform === "win32" ? "Windows chmod does not make a directory read-only; ACLs control folder access" : false }, () => {
  const d = tmp();
  const s = bare(d);
  s.kill("first");
  const logBefore = entries(d).length;
  fs.chmodSync(d, 0o555);
  try {
    assert.throws(() => s.lift(OWNER));
    assert.equal(s.isKilled(), true);
    assert.equal(entries(d).length, logBefore, "failed lift wrote to log!");
    assert.equal(entries(d).some((e) => e.event === "lift"), false);
  } finally {
    fs.chmodSync(d, 0o755);
  }
  assert.equal(s.lift(OWNER), true);
  assert.equal(s.guard("save_note").allowed, true);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 8. Final log write failure: restores stopped kill.json, throws clear error, recoverable ----
test("final log write failure during lift rolls back kill.json to stopped and throws clear error", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("first");
  const realOpen = fs.openSync;
  let tripped = false;
  let sawKillWrite = false;
  const realRename = fs.renameSync;
  fs.renameSync = function (oldP: fs.PathLike, newP: fs.PathLike) {
    if (String(newP) === killFile(d)) sawKillWrite = true;
    return realRename.call(fs, oldP, newP);
  } as typeof fs.renameSync;
  fs.openSync = function (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) {
    if (sawKillWrite && !tripped && String(p) === logFile(d) && flags === "a") {
      tripped = true;
      const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    }
    return realOpen.call(fs, p, flags, mode);
  } as typeof fs.openSync;
  try {
    assert.throws(() => s.lift(OWNER), /the stop was not lifted/);
  } finally {
    fs.openSync = realOpen;
    fs.renameSync = realRename;
  }
  assert.equal(tripped, true, "fault did not trigger");
  // Rollback restored killed: true in kill.json, and NO lift in log!
  const kf = JSON.parse(fs.readFileSync(killFile(d), "utf8"));
  assert.equal(kf.killed, true, "kill.json was not rolled back to killed: true");
  assert.equal(entries(d).some((e) => e.event === "lift"), false, "false lift in log after write failure");
  assert.equal(s.isKilled(), true);
  assert.equal(s.guard("save_note").allowed, false);
  // Owner can recover cleanly afterwards
  assert.equal(s.lift(OWNER), true);
  assert.equal(s.guard("save_note").allowed, true);
  assert.equal(verifyLog(logFile(d)).ok, true);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---- 9. Fault injection at EVERY file operation in kill() ----
const KILL_FAULTS = [
  "readdir_markers",
  "open_marker_first",
  "write_marker_first",
  "mkdir_switch_lock",
  "open_temp_kill",
  "write_temp_kill",
  "fsync_temp_kill",
  "rename_kill",
  "open_direct_kill",
  "open_marker_second",
  "open_log",
  "write_log",
  "unlink_old_marker",
] as const;

for (const fault of KILL_FAULTS) {
  test(`fault injection in kill(): ${fault} keeps agent stopped and log truthful`, () => {
    const d = tmp();
    const s = bare(d);
    s.kill("earlier"); // so there is an old marker to prune too
    const saved: Record<string, unknown> = {};
    const names = ["readdirSync", "openSync", "writeSync", "fsyncSync", "renameSync", "mkdirSync", "unlinkSync"] as const;
    let markerOpens = 0;
    let tempFd = -1;
    let markerFd = -1;
    let logFd = -1;
    let tripped = false;
    const boom = (msg: string) => {
      tripped = true;
      const e = new Error(msg) as NodeJS.ErrnoException;
      e.code = "EIO";
      throw e;
    };
    for (const n of names) {
      const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
      saved[n] = real;
      (fs as unknown as Record<string, unknown>)[n] = function (...args: unknown[]) {
        const p = String(args[0] ?? "");
        const base = path.basename(p);
        if (!tripped) {
          if (fault === "readdir_markers" && n === "readdirSync" && p === d) boom("readdir");
          if (fault === "open_marker_first" && n === "openSync" && base.startsWith("g.stop.hold.")) { markerOpens++; if (markerOpens === 1) boom("open_m1"); }
          if (fault === "open_marker_second" && n === "openSync" && base.startsWith("g.stop.hold.")) { markerOpens++; if (markerOpens === 2) boom("open_m2"); }
          if (fault === "mkdir_switch_lock" && n === "mkdirSync" && (p === path.join(d, "g.kill.tslock") || p.startsWith(path.join(d, "g.kill.tslock.tmp.")))) boom("switch_lock");
          if (fault === "open_temp_kill" && n === "openSync" && base.startsWith(".g.kill.")) boom("open_tmp");
          if (fault === "rename_kill" && n === "renameSync" && String(args[1]) === killFile(d)) boom("rename_kill");
          if (fault === "open_direct_kill" && n === "openSync" && p === killFile(d)) boom("direct_kill");
          if (fault === "open_log" && n === "openSync" && p === logFile(d) && args[1] === "a") boom("open_log");
          if (fault === "unlink_old_marker" && n === "unlinkSync" && base.startsWith("g.stop.hold.")) boom("unlink_old");
          if (fault === "write_marker_first" && n === "writeSync" && args[0] === markerFd) boom("write_m1");
          if (fault === "write_temp_kill" && n === "writeSync" && args[0] === tempFd) boom("write_tmp");
          if (fault === "fsync_temp_kill" && n === "fsyncSync" && args[0] === tempFd) boom("fsync_tmp");
          if (fault === "write_log" && n === "writeSync" && args[0] === logFd) boom("write_log");
        }
        const r = real.apply(fs, args);
        if (n === "openSync" && base.startsWith("g.stop.hold.") && markerFd === -1) markerFd = r as number;
        if (n === "openSync" && base.startsWith(".g.kill.")) tempFd = r as number;
        if (n === "openSync" && p === logFile(d) && args[1] === "a") logFd = r as number;
        return r;
      };
    }
    try {
      // For open_direct_kill, also fail temp kill so fallback triggers
      if (fault === "open_direct_kill") {
        const curOpen = fs.openSync;
        fs.openSync = function (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) {
          if (path.basename(String(p)).startsWith(".g.kill.")) {
            const e = new Error("tmp fail") as NodeJS.ErrnoException;
            e.code = "EIO";
            throw e;
          }
          return curOpen.call(fs, p, flags, mode);
        } as typeof fs.openSync;
      }
      s.kill("fault-test");
    } finally {
      for (const n of names) (fs as unknown as Record<string, unknown>)[n] = saved[n];
    }
    assert.equal(tripped, true, `fault ${fault} was not triggered`);
    assert.equal(s.isKilled(), true, `agent not stopped after kill fault ${fault}`);
    assert.equal(verifyLog(logFile(d)).ok, true, `log chain broken after kill fault ${fault}`);
    assert.equal(s.lift(OWNER), true, `owner could not lift after kill fault ${fault}`);
    assert.equal(s.guard("save_note").allowed, true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}

// ---- 10. Fault injection at EVERY file operation in lift() ----
const LIFT_FAULTS = [
  "mkdir_switch_lock",
  "readdir_snapshot",
  "read_log_check",
  "lstat_marker",
  "rename_persist_stopped",
  "unlink_marker",
  "readdir_after_unlink",
  "open_temp_kill_not_stopped",
  "write_temp_kill_not_stopped",
  "fsync_temp_kill_not_stopped",
  "rename_kill_not_stopped",
  "mkdir_final_log_lock",
  "open_final_log",
  "write_final_log",
] as const;

for (const fault of LIFT_FAULTS) {
  test(`fault injection in lift(): ${fault} leaves agent stopped, no false lift, and recoverable`, () => {
    const d = tmp();
    const s = bare(d);
    s.kill("first");
    if (fault === "rename_persist_stopped") {
      // Remove kill.json so step 3 actually writes kill.json as stopped
      fs.unlinkSync(killFile(d));
    }
    const saved: Record<string, unknown> = {};
    const names = ["readdirSync", "readFileSync", "lstatSync", "unlinkSync", "openSync", "writeSync", "fsyncSync", "renameSync", "mkdirSync"] as const;
    let sawSnapshot = false;
    let sawUnlink = false;
    let sawKillNotStopped = false;
    let tempFd = -1;
    let logFd = -1;
    let tripped = false;
    const boom = (msg: string) => {
      tripped = true;
      const e = new Error(msg) as NodeJS.ErrnoException;
      e.code = "EIO";
      throw e;
    };
    for (const n of names) {
      const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[n];
      saved[n] = real;
      (fs as unknown as Record<string, unknown>)[n] = function (...args: unknown[]) {
        const p = String(args[0] ?? "");
        const base = path.basename(p);
        if (!tripped) {
          if (fault === "mkdir_switch_lock" && n === "mkdirSync" && (p === path.join(d, "g.kill.tslock") || p.startsWith(path.join(d, "g.kill.tslock.tmp.")))) boom("switch_lock");
          if (fault === "readdir_snapshot" && n === "readdirSync" && p === d && !sawSnapshot) boom("snap");
          if (fault === "read_log_check" && n === "readFileSync" && p === logFile(d) && sawSnapshot && !sawUnlink) boom("log_chk");
          if (fault === "lstat_marker" && n === "lstatSync" && base.startsWith("g.stop.hold.") && sawSnapshot && !sawUnlink) boom("lstat");
          if (fault === "rename_persist_stopped" && n === "renameSync" && String(args[1]) === killFile(d) && !sawUnlink) boom("persist");
          if (fault === "unlink_marker" && n === "unlinkSync" && base.startsWith("g.stop.hold.")) boom("unlink");
          if (fault === "readdir_after_unlink" && n === "readdirSync" && p === d && sawUnlink && !sawKillNotStopped) boom("after_unlink");
          if (fault === "open_temp_kill_not_stopped" && n === "openSync" && base.startsWith(".g.kill.") && sawUnlink) boom("open_tmp");
          if (fault === "write_temp_kill_not_stopped" && n === "writeSync" && args[0] === tempFd && sawUnlink) boom("write_tmp");
          if (fault === "fsync_temp_kill_not_stopped" && n === "fsyncSync" && args[0] === tempFd && sawUnlink) boom("fsync_tmp");
          if (fault === "rename_kill_not_stopped" && n === "renameSync" && String(args[1]) === killFile(d) && sawUnlink) boom("rename_not_stopped");
          if (fault === "mkdir_final_log_lock" && n === "mkdirSync" && (p === logFile(d) + ".tslock" || p.startsWith(logFile(d) + ".tslock.tmp.")) && sawKillNotStopped) boom("final_log_lock");
          if (fault === "open_final_log" && n === "openSync" && p === logFile(d) && args[1] === "a" && sawKillNotStopped) boom("open_final_log");
          if (fault === "write_final_log" && n === "writeSync" && args[0] === logFd && sawKillNotStopped) boom("write_final_log");
        }
        const r = real.apply(fs, args);
        if (n === "readdirSync" && p === d && !sawSnapshot) sawSnapshot = true;
        if (n === "unlinkSync" && base.startsWith("g.stop.hold.")) sawUnlink = true;
        if (n === "openSync" && base.startsWith(".g.kill.") && sawUnlink) tempFd = r as number;
        if (n === "renameSync" && String(args[1]) === killFile(d) && sawUnlink) sawKillNotStopped = true;
        if (n === "openSync" && p === logFile(d) && args[1] === "a" && sawKillNotStopped) logFd = r as number;
        return r;
      };
    }
    let threw = false;
    try {
      s.lift(OWNER);
    } catch {
      threw = true;
    } finally {
      for (const n of names) (fs as unknown as Record<string, unknown>)[n] = saved[n];
    }
    assert.equal(tripped, true, `fault ${fault} was not triggered`);
    // rename_persist_stopped falls back to direct write in restoreKillFileFromMarkers, so lift may still succeed cleanly;
    // every other fault must throw and leave agent stopped with no false lift.
    if (fault !== "rename_persist_stopped") {
      assert.equal(threw, true, `lift did not throw on fault ${fault}`);
      assert.equal(entries(d).some((e) => e.event === "lift"), false, `false lift logged on fault ${fault}`);
      assert.equal(s.isKilled(), true, `agent allowed after lift fault ${fault}`);
    }
    assert.equal(verifyLog(logFile(d)).ok, true, `log chain broken after lift fault ${fault}`);
    // Owner can always lift afterwards
    if (s.isKilled()) assert.equal(s.lift(OWNER), true);
    assert.equal(s.guard("save_note").allowed, true);
    fs.rmSync(d, { recursive: true, force: true });
  });
}
