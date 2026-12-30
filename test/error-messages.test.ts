import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirLock } from "../src/audit.js";
import { StopAuthority } from "../src/stopAuthority.js";

const OWNER = "Owner";
type Any = any; // Fault injection replaces overloads and private test hooks.

function failure(message: string, code = "EACCES"): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

class Patches {
  private undo: Array<() => void> = [];
  set(obj: Any, key: string, value: unknown): void {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: desc?.enumerable ?? false });
    this.undo.push(() => {
      if (desc) Object.defineProperty(obj, key, desc);
      else delete obj[key];
    });
  }
  restore(): void {
    while (this.undo.length > 0) this.undo.pop()!();
  }
}

function withDir(fn: (d: string, s: StopAuthority, p: Patches) => void): void {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ai-glasses-error-messages-"));
  const p = new Patches();
  try {
    fn(d, new StopAuthority("g", { stopOwner: OWNER, allow: ["save_note"], stateDir: d }), p);
  } finally {
    p.restore();
    fs.rmSync(d, { recursive: true, force: true });
  }
}

function caught(fn: () => unknown): Error | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err as Error;
  }
}

function events(s: StopAuthority): string[] {
  if (!fs.existsSync(s.log.path)) return [];
  return fs.readFileSync(s.log.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event);
}

type KillFileMode = "ok" | "direct" | "fail";
type LogMode = "ok" | "fail" | "fail after write";

for (const previousStop of [false, true]) {
  for (const busy of [false, true]) {
    for (const killMode of ["ok", "direct", "fail"] as KillFileMode[]) {
      for (const logMode of ["ok", "fail", "fail after write"] as LogMode[]) {
        test(
          `kill() messages for every marker combination: previous=${previousStop}, busy=${busy}, kill file=${killMode}, log=${logMode}`,
          () => {
            for (let mask = 0; mask < 16; mask++) {
              const m = [Boolean(mask & 1), Boolean(mask & 2), Boolean(mask & 4)];
              const fallback = Boolean(mask & 8);
              withDir((d, s, p) => {
                const label = JSON.stringify({ previousStop, busy, killMode, logMode, m, fallback });
                if (previousStop) s.kill("earlier", "earlier stop");
                if (busy) p.set(s, "trySwitchLock", () => null);

                let uniqueCalls = 0;
                let fallbackWrote = false;
                const wrote: number[] = [];
                const realOpen = fs.openSync;
                const realRename = fs.renameSync;
                p.set(fs, "openSync", (file: Any, flags: Any, ...rest: Any[]) => {
                  if (typeof file === "string") {
                    const base = path.basename(file);
                    if (path.dirname(file) === d && base.startsWith("g.stop.hold.")) {
                      const i = uniqueCalls++;
                      if (!m[i]) throw failure("marker name too long", "ENAMETOOLONG");
                      wrote.push(i + 1);
                    } else if (file === s.holdFile) {
                      if (!fallback) throw failure("fallback marker name too long", "ENAMETOOLONG");
                      fallbackWrote = true;
                    } else if (file === s.killFile && flags === "w" && killMode === "fail") {
                      throw failure("direct kill file write failed");
                    }
                  }
                  return (realOpen as Any)(file, flags, ...rest);
                });
                p.set(fs, "renameSync", (a: Any, b: Any) => {
                  if (String(b) === s.killFile && killMode !== "ok") throw failure("kill file rename failed");
                  return realRename(a, b);
                });
                const realAppend = s.log.append.bind(s.log);
                p.set(s.log, "append", (...args: Any[]) => {
                  if (logMode === "fail") return null;
                  const result = (realAppend as Any)(...args);
                  return logMode === "ok" ? result : null;
                });

                const err = caught(() => s.kill("anyone", "current stop"));
                p.restore();

                const killOk = killMode !== "fail";
                const logOk = logMode === "ok";
                const anyMarker = wrote.length > 0 || fallbackWrote;

                if (err === null) {
                  // Returning normally is only allowed when this call wrote a record
                  // or an earlier record remains.
                  assert.ok(anyMarker || killOk || logOk || previousStop || logMode === "fail after write", label);
                  // Every error condition must produce an error.
                  const lastUnique = wrote.includes(2) || wrote.includes(3);
                  if (busy && !anyMarker) assert.fail(`${label}: expected an error`);
                  if (busy && !lastUnique && !logOk) assert.fail(`${label}: expected an error`);
                  return;
                }
                const msg = err.message;

                if (msg.includes("the stop was written to the kill file and log")) {
                  assert.ok(killOk && logOk, `${label}: ${msg}`);
                }
                if (msg.includes("the stop was written to the kill file")) {
                  assert.ok(killOk, `${label}: ${msg}`);
                }
                if (msg.includes("the stop was written to the log")) assert.ok(logOk, `${label}: ${msg}`);

                if (msg === "kill file rename failed" || msg === "direct kill file write failed") {
                  assert.equal(anyMarker, false, label);
                  assert.equal(killOk, false, label);
                  assert.equal(previousStop, false, label);
                  return;
                }

                assert.equal(busy, true, `${label}: ${msg}`);
                assert.equal(wrote.includes(2) || wrote.includes(3), false, `${label}: ${msg}`);

                if (!logOk) {
                  assert.ok(msg.includes("the agent may not be stopped"), `${label}: ${msg}`);
                } else {
                  assert.equal(msg.includes("the agent may not be stopped"), false, `${label}: ${msg}`);
                }

                if (!anyMarker) {
                  assert.ok(msg.startsWith("could not create stop marker (marker name too long) while the kill switch lock was busy; "), `${label}: ${msg}`);
                  if (killOk && logOk) {
                    assert.ok(msg.endsWith("the stop was written to the kill file and log, verify the agent is stopped"), `${label}: ${msg}`);
                  } else if (killOk) {
                    assert.ok(msg.endsWith("the stop was written to the kill file, but the log write did not complete; the agent may not be stopped"), `${label}: ${msg}`);
                  } else if (logOk) {
                    assert.ok(msg.endsWith("the stop was written to the log, but the kill file write did not complete; verify the agent is stopped"), `${label}: ${msg}`);
                  } else {
                    assert.ok(msg.endsWith("neither the kill file write nor the log write completed; the agent may not be stopped"), `${label}: ${msg}`);
                  }
                } else {
                  assert.equal(logOk, false, label);
                  assert.ok(msg.startsWith("could not create a unique stop marker (marker name too long) and could not write the stop log while the kill switch lock was busy; "), `${label}: ${msg}`);
                  assert.equal(msg.includes("the first unique stop marker"), wrote.includes(1), `${label}: ${msg}`);
                  assert.equal(msg.includes("the fallback stop marker g.stop.hold"), fallbackWrote, `${label}: ${msg}`);
                  assert.equal(msg.includes("the stop was written to the kill file"), killOk, `${label}: ${msg}`);
                  assert.equal(msg.includes("the kill file write did not complete"), !killOk, `${label}: ${msg}`);
                }
              });
            }
          },
        );
      }
    }
  }
}

test("kill() warns when another holder really has the switch lock and no marker or log entry is written", () => {
  withDir((d, s, p) => {
    const release = acquireDirLock(path.join(d, "g.kill.tslock"), { timeoutMs: 1000, allowReentrant: false });
    assert.ok(release);
    try {
      const realOpen = fs.openSync;
      p.set(fs, "openSync", (file: Any, flags: Any, ...rest: Any[]) => {
        if (typeof file === "string" && path.basename(file).startsWith("g.stop.hold")) {
          throw failure("marker name too long", "ENAMETOOLONG");
        }
        return (realOpen as Any)(file, flags, ...rest);
      });
      p.set(s.log, "append", () => null);
      const err = caught(() => s.kill("anyone", "busy"));
      p.restore();
      assert.ok(err);
      assert.equal(
        err.message,
        "could not create stop marker (marker name too long) while the kill switch lock was busy; " +
        "the stop was written to the kill file, but the log write did not complete; the agent may not be stopped",
      );
      assert.equal(JSON.parse(fs.readFileSync(s.killFile, "utf8")).killed, true);
      assert.deepEqual(events(s), []);
    } finally {
      p.restore();
      release();
    }
  });
});

function blockRollback(s: StopAuthority, p: Patches): void {
  const realOpen = fs.openSync;
  const realRename = fs.renameSync;
  let liftedFileWritten = false;
  p.set(fs, "renameSync", (a: Any, b: Any) => {
    if (String(b) === s.killFile) {
      const data = JSON.parse(fs.readFileSync(a, "utf8"));
      if (data.killed === false) {
        const result = realRename(a, b);
        liftedFileWritten = true;
        return result;
      }
      if (liftedFileWritten) throw failure("rollback rename failed");
    }
    return realRename(a, b);
  });
  p.set(fs, "openSync", (file: Any, flags: Any, ...rest: Any[]) => {
    if (liftedFileWritten && file === s.killFile && flags === "w") throw failure("rollback write failed");
    return (realOpen as Any)(file, flags, ...rest);
  });
}

for (const logMode of ["ok", "fail", "fail after write", "log lock fails", "recheck fails"] as const) {
  for (const rollbackFails of [false, true]) {
    for (const newer of ["none", "before kill file", "after kill file", "in log"] as const) {
      test(`lift() message: log=${logMode}, rollback fails=${rollbackFails}, newer stop=${newer}`, () => {
        withDir((d, s, p) => {
          s.kill("anyone", "initial");
          const another = new StopAuthority("g", { stopOwner: OWNER, allow: ["save_note"], stateDir: d });
          if (rollbackFails) blockRollback(s, p);

          const addMarker = () => fs.writeFileSync(s.holdFile, JSON.stringify({ killed: true, by: "newer" }));
          if (newer === "before kill file" || newer === "in log") {
            const realUnlink = (s as Any).unlinkMarker.bind(s);
            let done = false;
            p.set(s, "unlinkMarker", (marker: string) => {
              realUnlink(marker);
              if (!done) {
                done = true;
                if (newer === "before kill file") addMarker();
                else another.log.append({ event: "stop", agent_id: "g", by: "newer" });
              }
            });
          }

          const realLock = s.log.withLogLock.bind(s.log);
          let locks = 0;
          p.set(s.log, "withLogLock", (...args: Any[]) => {
            locks++;
            if (locks === 2) {
              if (newer === "after kill file") addMarker();
              if (logMode === "log lock fails") {
                return { ok: false, error: new Error("could not lock the evidence log in time") };
              }
              if (logMode === "recheck fails") {
                p.set(s, "listHoldMarkers", () => { throw failure("cannot list markers", "EIO"); });
              }
            }
            return (realLock as Any)(...args);
          });

          const realAppend = s.log.appendHoldingLock.bind(s.log);
          p.set(s.log, "appendHoldingLock", (...args: Any[]) => {
            if (logMode === "fail") return null;
            const result = (realAppend as Any)(...args);
            return logMode === "fail after write" ? null : result;
          });

          let result: boolean | null = null;
          const err = caught(() => { result = s.lift(OWNER, "lift"); });
          p.restore();
          const stopped = s.isKilled();
          const log = events(s);

          if (logMode === "ok") {
            assert.equal(err, null);
            assert.equal(result, newer === "none");
            assert.equal(stopped, newer !== "none");
            return;
          }
          assert.ok(err, "lift() should throw");
          const msg = err.message;
          if (msg.includes("The agent stays stopped")) assert.equal(stopped, true, msg);
          if (msg.includes("The agent is not stopped")) assert.equal(stopped, false, msg);
          assert.ok(msg.includes(stopped ? "The agent stays stopped." : "The agent is not stopped."), msg);

          const liftInLog = log.includes("lift");
          if (liftInLog) {
            assert.ok(msg.includes(`the lift entry is in ${s.log.path}`), msg);
            assert.equal(msg.includes("could not write the lift"), false, msg);
            const kf = JSON.parse(fs.readFileSync(s.killFile, "utf8"));
            if (rollbackFails) {
              assert.equal(kf.killed, false);
              assert.equal(stopped, false, msg);
              assert.ok(msg.startsWith("lift() did not complete: "), msg);
              assert.ok(msg.includes("The kill file does not record a stopped state."), msg);
            } else {
              assert.equal(kf.killed, true);
              assert.ok(msg.startsWith("the stop was not lifted: "), msg);
              assert.ok(msg.includes("The kill file says the agent is stopped."), msg);
            }
          } else if (logMode === "recheck fails") {
            assert.ok(msg.includes("could not check for a newer stop (Error: cannot list markers)"), msg);
            assert.ok(msg.includes(`no lift entry was written to ${s.log.path}`), msg);
          } else if (logMode === "log lock fails") {
            assert.ok(msg.startsWith(`the stop was not lifted: could not write the lift to ${s.log.path} (Error: could not lock the evidence log in time).`), msg);
          } else if (newer === "before kill file" || newer === "after kill file" || newer === "in log") {
            assert.ok(msg.startsWith(`the stop was not lifted: could not write lift_superseded to ${s.log.path}.`), msg);
          } else {
            assert.ok(msg.startsWith(`the stop was not lifted: could not write the lift to ${s.log.path}.`), msg);
          }
        });
      });
    }
  }
}

for (const initial of ["stopped", "not stopped"] as const) {
  for (const kind of ["lock error", "list error", "damaged log", "directory marker", "lost lock"] as const) {
    test(`lift() refusal message: initial=${initial}, ${kind}`, () => {
      withDir((d, s, p) => {
        if (initial === "stopped") s.kill("anyone", "initial");
        const switchLock = path.join(d, "g.kill.tslock");
        if (kind === "lock error") {
          const realMkdir = fs.mkdirSync;
          p.set(fs, "mkdirSync", (file: Any, ...rest: Any[]) => {
            if (String(file).startsWith(switchLock + ".tmp.")) throw failure("cannot create lock");
            return (realMkdir as Any)(file, ...rest);
          });
        } else if (kind === "list error") {
          const realRead = fs.readdirSync;
          p.set(fs, "readdirSync", (file: Any, ...rest: Any[]) => {
            if (String(file) === d && rest.length === 0) throw failure("cannot list", "EIO");
            return (realRead as Any)(file, ...rest);
          });
          p.set(s, "listHoldMarkers", () => { throw failure("cannot list", "EIO"); });
        } else if (kind === "damaged log") {
          fs.appendFileSync(s.log.path, "bad\n");
        } else if (kind === "directory marker") {
          fs.mkdirSync(s.holdFile);
        } else {
          const real = (s as Any).listHoldMarkers.bind(s);
          let done = false;
          p.set(s, "listHoldMarkers", () => {
            const out = real();
            if (!done) {
              done = true;
              fs.rmSync(switchLock, { recursive: true, force: true });
              fs.mkdirSync(switchLock);
              fs.writeFileSync(path.join(switchLock, "owner"), `pid=${process.pid}\nhost=${os.hostname()}\ntoken=ffffffffffffffffffffffffffffffff`);
            }
            return out;
          });
        }
        const err = caught(() => s.lift(OWNER, "lift"));
        // While the folder cannot be listed, the guard itself reports stopped.
        const stopped = s.isKilled();
        p.restore();
        assert.ok(err);
        if (kind === "list error") {
          assert.equal(s.isKilled(), initial === "stopped");
          assert.ok(err.message.includes("The agent stays stopped, and nothing was changed."), err.message);
          return;
        }
        assert.equal(stopped, initial === "stopped" || kind === "damaged log" || kind === "directory marker", err.message);
        const prefix = stopped ? "The agent stays stopped, and " : "The agent is not stopped, and ";
        assert.ok(err.message.includes(prefix + (kind === "lost lock" ? "no stop marker was removed." : "nothing was changed.")), err.message);
      });
    });
  }
}

test("lift() refusals for a caller who is not the owner or has the wrong key claim no record", () => {
  withDir((d, _s, _p) => {
    const s = new StopAuthority("g", { stopOwner: OWNER, allow: ["save_note"], stateDir: d, ownerKeySha256: "0".repeat(64) });
    s.kill("anyone");
    assert.equal(caught(() => s.lift("someone"))?.message, `only the stop owner (${OWNER}) can lift the stop`);
    assert.equal(caught(() => s.lift(OWNER, "", "wrong"))?.message, "owner key did not match");
    assert.equal(s.isKilled(), true);
  });
});

for (const kind of ["marker", "kill file"] as const) {
  for (const restoreFails of [false, true]) {
    test(`Windows lift() message when removing or writing fails: ${kind}, restore fails=${restoreFails}`, () => {
      withDir((d, s, p) => {
        s.kill("anyone", "initial");
        if (restoreFails) {
          // Only a marker holds the stop.
          fs.writeFileSync(s.killFile, JSON.stringify({ killed: false }));
        }
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        p.set(process, "platform", "win32");
        const realNow = Date.now;
        let offset = 0;
        p.set(Date, "now", () => realNow() + (offset += 2000));
        try {
          if (kind === "marker") {
            const realUnlink = fs.unlinkSync;
            p.set(fs, "unlinkSync", (file: Any) => {
              if (String(file).includes(".stop.hold")) throw failure("marker is open", "EPERM");
              return realUnlink(file);
            });
          } else {
            const realRename = fs.renameSync;
            p.set(fs, "renameSync", (a: Any, b: Any) => {
              if (String(b) === s.killFile) throw failure("kill file is open", "EPERM");
              return realRename(a, b);
            });
            const realOpen = fs.openSync;
            p.set(fs, "openSync", (file: Any, flags: Any, ...rest: Any[]) => {
              if (file === s.killFile && flags === "w") throw failure("kill file is open", "EPERM");
              return (realOpen as Any)(file, flags, ...rest);
            });
          }
          const err = caught(() => s.lift(OWNER, "lift"));
          p.restore();
          assert.ok(err);
          assert.equal(err.name, "PermissionError");
          const stopped = s.isKilled();
          assert.ok(err.message.includes(stopped ? "The agent stays stopped." : "The agent is not stopped."), err.message);
          if (kind === "marker") {
            assert.ok(err.message.startsWith("the stop was not lifted: could not remove stop marker "), err.message);
            assert.equal(stopped, true);
          } else {
            assert.ok(err.message.startsWith(`the stop was not lifted: could not replace kill file ${s.killFile}`), err.message);
          }
        } finally {
          p.restore();
          Object.defineProperty(process, "platform", platform);
        }
      });
    });
  }
}


test("a lock with the same hostname and a different boot ID is kept while fresh and reclaimed after 30 seconds", (ctx) => {
  if (process.platform !== "linux") {
    ctx.skip("boot IDs are recorded on Linux");
    return;
  }
  withDir((d) => {
    const lockDir = path.join(d, "boot.tslock");
    fs.mkdirSync(lockDir);
    const owner = [
      `pid=${process.pid}`,
      `host=${os.hostname()}`,
      "token=other-boot-owner",
      `pidns=${fs.readlinkSync("/proc/self/ns/pid")}`,
      "boot=00000000-0000-0000-0000-000000000000",
      "start=1",
    ].join("\n");
    fs.writeFileSync(path.join(lockDir, "owner"), owner);

    const fresh = acquireDirLock(lockDir, { timeoutMs: 100, allowReentrant: false });
    if (fresh) fresh();
    assert.equal(fresh, null, "a fresh lock from a different boot ID was taken");
    assert.equal(fs.readFileSync(path.join(lockDir, "owner"), "utf8"), owner);

    const recent = new Date(Date.now() - 29000);
    fs.utimesSync(lockDir, recent, recent);
    const early = acquireDirLock(lockDir, { timeoutMs: 100, allowReentrant: false });
    if (early) early();
    assert.equal(early, null, "a lock from a different boot ID was taken before 30 seconds");

    const old = new Date(Date.now() - 31000);
    fs.utimesSync(lockDir, old, old);
    const later = acquireDirLock(lockDir, { timeoutMs: 1000, allowReentrant: false });
    assert.ok(later, "a lock left from before a reboot was not reclaimed after 30 seconds");
    later();
    assert.equal(fs.existsSync(lockDir), false);
  });
});
