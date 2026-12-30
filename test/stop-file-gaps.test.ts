/**
 * Regression tests for the stop file gaps: a missing, rewritten or unreadable
 * kill file must not clear a recorded stop, a stop must not wait on a lock,
 * a stop that arrives during an owner lift must not be lost, and the owner
 * can lift afterwards.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GlassesStopController, StopAuthority, verifyLog } from "../src/index.js";

const OWNER = "Jordan Lee";
const ALLOW = ["show_cue", "save_note", "capture_photo"];
const here = path.dirname(fileURLToPath(import.meta.url));
const indexUrl = pathToFileURL(path.join(here, "..", "src", "index.js")).href;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "stop-gaps-"));
}
function bare(dir: string): StopAuthority {
  return new StopAuthority("g", { stopOwner: OWNER, allow: ALLOW, stateDir: dir });
}
function ctl(dir: string): GlassesStopController {
  return new GlassesStopController("g", { stopOwner: OWNER, allow: ALLOW, stateDir: dir });
}
const killFile = (dir: string) => path.join(dir, "g.kill.json");
const holdFile = (dir: string) => path.join(dir, "g.stop.hold");
const logFile = (dir: string) => path.join(dir, "g.log.jsonl");
const stateFile = (dir: string) => path.join(dir, "glasses-state.json");
function allowed(x: StopAuthority | GlassesStopController): boolean {
  return x instanceof StopAuthority ? x.guard("save_note").allowed : x.guardAction("save_note").allowed;
}
function entries(dir: string): Record<string, unknown>[] {
  const p = logFile(dir);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}
function count(dir: string, event: string): number {
  return entries(dir).filter((e) => e.event === event).length;
}
function child(code: string, dir: string): void {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, dir]);
  assert.equal(r.status, 0, String(r.stderr));
}
const KILL_CHILD = `
  import { StopAuthority } from ${JSON.stringify(indexUrl)};
  const s = new StopAuthority("g", { stopOwner: ${JSON.stringify(OWNER)}, allow: ["save_note"], stateDir: process.argv[1] });
  s.kill("during lift");
`;

test("gap 1: hard stop, kill file deleted, glasses state set ACTIVE stays stopped", () => {
  const d = tmp();
  const g = ctl(d);
  g.hardStop("anyone");
  fs.unlinkSync(killFile(d));
  fs.writeFileSync(stateFile(d), JSON.stringify({ state: "ACTIVE" }));
  assert.equal(allowed(g), false);
  assert.equal(allowed(ctl(d)), false);
  assert.equal(g.checkCapture("camera").allowed, false);
});

test("gap 2: direct stopAuthority.kill, then kill file deleted stays stopped", () => {
  const d = tmp();
  const g = ctl(d);
  g.stopAuthority.kill("anyone", "direct");
  fs.unlinkSync(killFile(d));
  assert.equal(allowed(g), false);
  assert.equal(allowed(ctl(d)), false);
});

test("gap 3: bare StopAuthority kill, then kill file deleted stays stopped", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.unlinkSync(killFile(d));
  assert.equal(allowed(s), false);
  assert.equal(bare(d).isKilled(), true);
});

test("kill file rewritten to not stopped stays stopped until the owner lifts", () => {
  for (const body of ['{"killed": false}', '{"killed": 0}', '{"killed": null}', "{}", "[]"]) {
    const d = tmp();
    const s = bare(d);
    s.kill("anyone");
    fs.writeFileSync(killFile(d), body);
    assert.equal(allowed(s), false, body);
  }
});

test("kill file replaced by a dangling symlink stays stopped", (t) => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.unlinkSync(killFile(d));
  try {
    fs.symlinkSync(path.join(d, "nowhere"), killFile(d));
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("Windows symlink creation requires Administrator or Developer Mode");
      return;
    }
    throw err;
  }
  assert.equal(allowed(s), false);
});

test("marker keeps the stop even if the kill file and the log are both deleted", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.unlinkSync(killFile(d));
  fs.unlinkSync(logFile(d));
  assert.equal(allowed(s), false);
});

test("log alone keeps the stop when the kill file and the marker are deleted", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.unlinkSync(killFile(d));
  for (const f of fs.readdirSync(d)) if (f.startsWith("g.stop.hold")) fs.unlinkSync(path.join(d, f));
  assert.equal(allowed(s), false);
});

test("owner lift works after the kill file was deleted, and survives restart", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.unlinkSync(killFile(d));
  assert.equal(allowed(s), false);
  s.lift(OWNER);
  assert.equal(allowed(s), true);
  assert.equal(allowed(bare(d)), true);
  assert.equal(fs.existsSync(holdFile(d)), false);
});

test("controller owner lift works after kill file deleted and glasses state set ACTIVE", () => {
  const d = tmp();
  const g = ctl(d);
  g.hardStop("anyone");
  fs.unlinkSync(killFile(d));
  fs.writeFileSync(stateFile(d), JSON.stringify({ state: "ACTIVE" }));
  const r = g.lift(OWNER);
  assert.equal(r.allowed, true);
  assert.equal(allowed(ctl(d)), true);
});

test("normal stop and owner lift still work, and a later stop holds", () => {
  const d = tmp();
  const g = ctl(d);
  assert.equal(allowed(g), true);
  g.hardStop("anyone");
  assert.equal(allowed(g), false);
  assert.equal(g.lift(OWNER).allowed, true);
  assert.equal(allowed(ctl(d)), true);
  g.hardStop("anyone");
  fs.unlinkSync(killFile(d));
  assert.equal(allowed(ctl(d)), false);
  assert.throws(() => bare(d).lift("someone else"), /only the stop owner/);
  assert.equal(allowed(bare(d)), false);
});

test("lift with a damaged log is refused and changes nothing", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("anyone");
  fs.appendFileSync(logFile(d), "junk\n");
  const before = fs.readFileSync(killFile(d), "utf8");
  assert.throws(() => s.lift(OWNER), /not lifted/);
  assert.equal(fs.readFileSync(killFile(d), "utf8"), before);
  assert.equal(s.isKilled(), true);
});

test("kill file that cannot be replaced: the stop still takes effect", () => {
  const d = tmp();
  const s = bare(d);
  s.guard("save_note");
  fs.writeFileSync(killFile(d), '{"killed": false}');
  fs.chmodSync(killFile(d), 0o444);
  try {
    s.kill("anyone");
    assert.equal(allowed(s), false);
  } finally {
    fs.chmodSync(killFile(d), 0o644);
  }
});

test("kill file path is a directory: the stop still takes effect", () => {
  const d = tmp();
  const s = bare(d);
  fs.mkdirSync(killFile(d));
  s.kill("anyone");
  assert.equal(allowed(s), false);
});

test("a stop takes effect at once while the log lock is held", async () => {
  const d = tmp();
  const s = bare(d);
  s.guard("save_note");
  fs.mkdirSync(logFile(d) + ".tslock");
  const proc = spawn(process.execPath, ["--input-type=module", "-e", KILL_CHILD, d], { stdio: "ignore" });
  const t0 = Date.now();
  let stoppedAfter = -1;
  while (Date.now() - t0 < 5000) {
    if (bare(d).isKilled()) { stoppedAfter = Date.now() - t0; break; }
    await new Promise((r) => setTimeout(r, 10));
  }
  const exit = new Promise<void>((r) => proc.on("exit", () => r()));
  fs.rmdirSync(logFile(d) + ".tslock");
  await exit;
  assert.ok(stoppedAfter >= 0 && stoppedAfter < 1000, `stopped after ${stoppedAfter} ms`);
  assert.equal(allowed(bare(d)), false);
  assert.equal(count(d, "stop"), 1);
});


/**
 * Run an owner lift, and when the lift is about to write "not stopped" to the
 * kill file, first run a stop in another process. Works for a direct write
 * (main) and for a temp file plus rename (fix).
 */
function liftWithStopBeforeKillFileWrite(d: string, s: StopAuthority): boolean {
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  let injected = false;
  const isLiftWrite = (file: fs.PathLike): boolean => {
    try {
      return fs.readFileSync(file, "utf8").includes('"killed":false');
    } catch {
      return false;
    }
  };
  fs.writeFileSync = ((file: fs.PathOrFileDescriptor, data: unknown, opts?: unknown) => {
    if (!injected && String(file) === killFile(d) && String(data).includes('"killed":false')) {
      injected = true;
      child(KILL_CHILD, d);
    }
    return (realWrite as (...a: unknown[]) => void)(file, data, opts);
  }) as typeof fs.writeFileSync;
  fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
    if (!injected && String(b) === killFile(d) && isLiftWrite(a)) {
      injected = true;
      child(KILL_CHILD, d);
    }
    return realRename(a, b);
  }) as typeof fs.renameSync;
  try {
    s.lift(OWNER);
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  return injected;
}

test("a stop during an owner lift is not lost, and the owner can lift afterwards", () => {
  const d = tmp();
  const s = bare(d);
  s.kill("first");
  assert.equal(liftWithStopBeforeKillFileWrite(d, s), true, "the lift did not reach the kill file write");
  assert.equal(allowed(bare(d)), false);
  assert.equal(verifyLog(logFile(d)).ok, true);
  bare(d).lift(OWNER);
  assert.equal(allowed(bare(d)), true);
});

test("a stop during an owner lift is not lost when the earlier stop left no marker", () => {
  // State written by 0.1.0: kill file says stopped, log has the stop, no marker.
  const d = tmp();
  const s = bare(d);
  s.kill("first");
  if (fs.existsSync(holdFile(d))) fs.unlinkSync(holdFile(d));
  assert.equal(liftWithStopBeforeKillFileWrite(d, s), true);
  assert.equal(allowed(bare(d)), false);
  assert.equal(verifyLog(logFile(d)).ok, true);
  bare(d).lift(OWNER);
  assert.equal(allowed(bare(d)), true);
});
