/**
 * Append-only SHA-256 hash-chained JSON Lines audit log.
 *
 * Same format as stop-authority 0.2.4 / 0.2.5 (stop_authority/log.py):
 * - the first entry has prev = 64 zeros
 * - each entry's hash is SHA-256 of the canonical JSON of the entry without
 *   its "hash" field (sorted keys, compact separators, Python escaping)
 * - each line is written as Python json.dumps(entry, sort_keys=True)
 *
 * So a log written here passes `stop-authority verify-log`, and a log written
 * by the Python package passes `ai-glasses-stop verify-log` from this package.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonical, parsePreservingNumbers, pyDumpsSorted, PyFloat, RawNumber } from "./canonical.js";

export const GENESIS = "0".repeat(64);
export const LOCK_TIMEOUT_MS = 30000;
const DEAD_OWNER_GRACE_MS = 250;
const ORPHAN_LOCK_MS = 750;

const PROCESS_PID_NS = (() => {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
})();

const PROCESS_BOOT_ID = (() => {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
})();

export type Entry = Record<string, unknown>;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Hash of a payload. The log keeps the hash, not the payload. */
export function payloadDigest(payload: unknown): string {
  return sha256Hex(canonical(payload === undefined ? null : payload));
}

export const WIN_FILE_RETRY_TIMEOUT_MS = 1500;

export function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isWinSharingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Rename src over dst, retrying with bounded exponential backoff on Windows
 * when another process briefly holds dst open (EPERM/EACCES/EBUSY).
 */
export function winRetryRename(
  src: string,
  dst: string,
  timeoutMs = WIN_FILE_RETRY_TIMEOUT_MS,
  forceRetry = false,
): void {
  if (process.platform !== "win32" && !forceRetry) {
    fs.renameSync(src, dst);
    return;
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let delay = 5;
  for (;;) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      if (!isWinSharingError(err)) throw err;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw err;
      sleepMs(Math.min(delay, remaining));
      delay = Math.min(delay * 2, 50);
    }
  }
}

interface HeldLock {
  depth: number;
  token: string;
}

const heldDirLocks = new Map<string, HeldLock>();

function swapCase(s: string): string {
  let out = "";
  for (const ch of s) {
    const lo = ch.toLowerCase();
    const hi = ch.toUpperCase();
    out += ch === lo ? hi : lo;
  }
  return out;
}

const caseInsensitiveDirs = new Map<string, boolean>();

/** True when dir is on a filesystem that ignores letter case in file names. */
function dirIsCaseInsensitive(dir: string): boolean {
  const cached = caseInsensitiveDirs.get(dir);
  if (cached !== undefined) return cached;
  let result: boolean | null = null;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name.toLowerCase().endsWith(".tmp")) continue;
      const swapped = swapCase(entry.name);
      if (swapped === entry.name) continue;
      const p1 = path.join(dir, entry.name);
      const p2 = path.join(dir, swapped);
      try {
        const a = fs.statSync(p1, { bigint: true });
        const b = fs.statSync(p2, { bigint: true });
        result = a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          try {
            fs.lstatSync(p1);
          } catch (lstatErr) {
            if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") continue;
          }
          result = false;
          break;
        }
      }
    }
  } catch {
    result = null;
  }
  if (result === null) {
    const tmpName = `.sa-lockcase-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
    const tmpPath = path.join(dir, tmpName);
    try {
      const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.closeSync(fd);
      try {
        const other = path.join(dir, swapCase(tmpName));
        try {
          const a = fs.statSync(tmpPath, { bigint: true });
          const b = fs.statSync(other, { bigint: true });
          result = a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
        } catch (err) {
          result = (err as NodeJS.ErrnoException).code === "ENOENT"
            ? false
            : process.platform === "win32" || process.platform === "darwin";
        }
      } finally {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    } catch {
      result = process.platform === "win32" || process.platform === "darwin";
    }
  }
  caseInsensitiveDirs.set(dir, result);
  return result;
}

/**
 * Key for the in-process lock map. On a case-insensitive filesystem, Bot and bot
 * name the same lock folder, so the key ignores case.
 */
function lockMapKey(lockDir: string): string {
  const resolved = path.resolve(lockDir);
  const parent = path.dirname(resolved);
  return dirIsCaseInsensitive(parent) ? resolved.toLowerCase() : resolved;
}

export function isDirLockHeld(lockDir: string): boolean {
  return (heldDirLocks.get(lockMapKey(lockDir))?.depth ?? 0) > 0;
}

interface ParsedLockOwner {
  pid: number;
  host: string;
  token: string | null;
  pidns: string;
  boot: string;
  start: string;
}

/**
 * Linux process start time from /proc/<pid>/stat field 22.
 * The command name is inside parentheses and may itself contain spaces or ')'.
 * Parse from the last ')' so those names do not shift the field index.
 * Returns null when the value is missing or unreadable.
 */
function readProcStartTime(pid: number): string | null {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    if (close < 0) return null;
    const rest = text.slice(close + 1).trim().split(/\s+/);
    // rest[0] is field 3 (state), so field 22 is rest[19].
    const start = rest[19];
    if (!start || !/^\d+$/.test(start)) return null;
    return start;
  } catch {
    return null;
  }
}

const PROCESS_START_TIME = readProcStartTime(process.pid) ?? "";

function formatLockOwner(token: string): string {
  return [
    `pid=${process.pid}`,
    `host=${os.hostname()}`,
    `token=${token}`,
    `pidns=${PROCESS_PID_NS}`,
    `boot=${PROCESS_BOOT_ID}`,
    `start=${PROCESS_START_TIME}`,
  ].join("\n");
}

function parseLockOwner(text: string): ParsedLockOwner | null {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  if (lines[0].startsWith("pid=")) {
    const kv = new Map<string, string>();
    for (const line of lines) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      kv.set(line.slice(0, idx), line.slice(idx + 1));
    }
    const pid = Number(kv.get("pid"));
    const host = kv.get("host") ?? "";
    const token = kv.get("token") ?? "";
    if (!Number.isInteger(pid) || pid <= 0 || !host || !token) return null;
    return {
      pid,
      host,
      token,
      pidns: kv.get("pidns") ?? "",
      boot: kv.get("boot") ?? "",
      start: kv.get("start") ?? "",
    };
  }
  // Legacy 2-line format ("<pid>\n<host>") written by earlier versions or external tests
  if (lines.length >= 2) {
    const pid = Number(lines[0]);
    const host = lines[1];
    if (Number.isInteger(pid) && pid > 0 && host.length > 0) {
      return { pid, host, token: null, pidns: "", boot: "", start: "" };
    }
  }
  return null;
}

function readOwnerRaw(dir: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, "owner"), "utf8");
  } catch {
    return null;
  }
}

function readLockOwner(dir: string): ParsedLockOwner | null {
  const raw = readOwnerRaw(dir);
  return raw === null ? null : parseLockOwner(raw);
}

/**
 * Verify this process still owns lockDir via its unique per-acquisition token.
 * Throws if this process holds lockDir in memory but the on-disk lock was lost
 * or replaced, so a slow holder never writes after losing its lock.
 */
export function assertDirLockOwned(lockDir: string): void {
  const key = lockMapKey(lockDir);
  const held = heldDirLocks.get(key);
  if (!held) return;
  const onDisk = readLockOwner(lockDir);
  if (!onDisk || onDisk.token !== held.token) {
    throw new Error(`lost lock ownership for ${lockDir}; refusing to write`);
  }
}

/**
 * True when the recorded owner is gone. A dead PID is gone. On Linux, a live PID
 * whose start time differs from the recorded start time is a reused PID, so the
 * original owner is gone. If the start time is missing or unreadable, fall back
 * to the PID check only. A confirmed live owner is never treated as dead.
 */
function ownerIsDead(owner: ParsedLockOwner): boolean {
  if (isPidDead(owner.pid)) return true;
  if (!owner.start) return false;
  const current = readProcStartTime(owner.pid);
  if (current === null) return false;
  return current !== owner.start;
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function tryReclaimStaleLock(lockDir: string, maxAgeMs: number): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockDir);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;
  const age = Date.now() - st.mtimeMs;
  const rawOwner = readOwnerRaw(lockDir);
  const owner = rawOwner === null ? null : parseLockOwner(rawOwner);

  let reclaimable = false;
  if (owner !== null) {
    if (owner.host === os.hostname()) {
      if (owner.boot && PROCESS_BOOT_ID && owner.boot !== PROCESS_BOOT_ID) {
        // Two live machines can share a hostname: treat a different boot ID like a different host.
        if (age > maxAgeMs) reclaimable = true;
      } else if (!owner.pidns || !PROCESS_PID_NS || owner.pidns === PROCESS_PID_NS) {
        // Same host and same PID namespace: reclaim only if the owner PID is dead.
        // Never steal a confirmed live holder's lock, even past maxAgeMs.
        if (age >= DEAD_OWNER_GRACE_MS && ownerIsDead(owner)) {
          reclaimable = true;
        }
      } else {
        // Different PID namespace (for example two containers sharing a folder and hostname):
        // PID checks are unsafe across namespaces; fall back only to maxAgeMs.
        if (age > maxAgeMs) reclaimable = true;
      }
    } else {
      // Different host on a shared filesystem: cannot probe PID; fall back to maxAgeMs.
      if (age > maxAgeMs) reclaimable = true;
    }
  } else {
    // Missing or incomplete owner file (orphan directory): reclaim after ORPHAN_LOCK_MS.
    if (age >= ORPHAN_LOCK_MS) reclaimable = true;
  }

  if (!reclaimable) return;

  // Atomic move-verify-restore: rename lockDir to a unique private path, then
  // re-verify that its owner matches what we inspected before deleting. If another
  // process replaced lockDir with a fresh lock in between, restore it immediately.
  const trash = `${lockDir}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(lockDir, trash);
  } catch {
    return;
  }
  let verified = false;
  try {
    const movedRaw = readOwnerRaw(trash);
    if (rawOwner !== null) {
      verified = movedRaw === rawOwner;
    } else {
      const movedSt = fs.lstatSync(trash);
      verified = movedRaw === null && Date.now() - movedSt.mtimeMs >= ORPHAN_LOCK_MS;
    }
  } catch {
    verified = false;
  }
  if (verified) {
    try {
      fs.rmSync(trash, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure on already-moved trash dir
    }
  } else {
    try {
      fs.renameSync(trash, lockDir);
    } catch {
      // another process already acquired lockDir; leave lockDir untouched
    }
  }
}

function releaseDirLock(lockDir: string, token: string): void {
  const onDisk = readLockOwner(lockDir);
  if (!onDisk || onDisk.token !== token) return;
  const relTmp = `${lockDir}.rel.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(lockDir, relTmp);
  } catch {
    return;
  }
  const moved = readLockOwner(relTmp);
  if (moved && moved.token === token) {
    try {
      fs.rmSync(relTmp, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure on already-moved release dir
    }
  } else {
    try {
      fs.renameSync(relTmp, lockDir);
    } catch {
      // another process already acquired lockDir; leave lockDir untouched
    }
  }
}

/**
 * Cross-process lock using an exclusive lock directory with a random per-lock
 * owner token. Creates a staging directory with the owner file already inside
 * and renames it into place atomically so there is no gap between lock creation
 * and writing the owner record. Re-entrant within the same process.
 *
 * Reclaims locks whose owner process died on the same host and PID namespace
 * (after 250 ms), or orphan directories without a valid owner file (after 750 ms).
 * Never steals a lock held by a confirmed live process on the same host and
 * PID namespace; cross-host or cross-namespace locks fall back to staleMs (30 s).
 */
export function acquireDirLock(
  lockDir: string,
  opts: { timeoutMs?: number; staleMs?: number; allowReentrant?: boolean } = {},
): (() => void) | null {
  const key = lockMapKey(lockDir);
  const allowReentrant = opts.allowReentrant ?? true;
  const existing = heldDirLocks.get(key);
  if (existing && existing.depth > 0) {
    if (!allowReentrant) return null;
    existing.depth += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = heldDirLocks.get(key);
      if (!cur || cur.depth <= 1) heldDirLocks.delete(key);
      else cur.depth -= 1;
    };
  }
  const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const token = randomBytes(16).toString("hex");
  const stagingDir = `${lockDir}.tmp.${process.pid}.${token.slice(0, 8)}`;
  fs.mkdirSync(stagingDir);
  let acquired = false;
  try {
    fs.writeFileSync(path.join(stagingDir, "owner"), formatLockOwner(token));
    for (;;) {
      let exists = true;
      try {
        fs.lstatSync(lockDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") exists = false;
        else throw err;
      }
      if (!exists) {
        try {
          fs.renameSync(stagingDir, lockDir);
          acquired = true;
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") {
            throw err;
          }
        }
      }
      tryReclaimStaleLock(lockDir, staleMs);
      if (Date.now() > deadline) return null;
      sleepMs(5);
    }
  } finally {
    if (!acquired) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  heldDirLocks.set(key, { depth: 1, token });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = heldDirLocks.get(key);
    if (!cur || cur.depth <= 1) {
      heldDirLocks.delete(key);
      releaseDirLock(lockDir, token);
    } else {
      cur.depth -= 1;
    }
  };
}

function withLock<T>(lockDir: string, fn: () => T, allowReadOnlyDirFallback = false): T {
  let release: (() => void) | null = null;
  try {
    release = acquireDirLock(lockDir, { timeoutMs: LOCK_TIMEOUT_MS, allowReentrant: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (allowReadOnlyDirFallback && (code === "EACCES" || code === "EPERM" || code === "EROFS")) {
      const parent = path.dirname(lockDir);
      let parentWritable = true;
      try {
        fs.accessSync(parent, fs.constants.W_OK);
      } catch {
        parentWritable = false;
      }
      let lockPresent = true;
      try {
        fs.lstatSync(lockDir);
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") lockPresent = false;
      }
      if (!parentWritable && !lockPresent) {
        return fn();
      }
    }
    throw err;
  }
  if (release === null) throw new Error("could not lock the evidence log in time");
  try {
    return fn();
  } finally {
    release();
  }
}

export class AuditLog {
  readonly path: string;

  constructor(logPath: string) {
    this.path = logPath;
    fs.mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
  }

  get lockPath(): string {
    return this.path + ".tslock";
  }

  private lastHash(): string {
    let text: string;
    try {
      text = fs.readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          fs.lstatSync(this.path);
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") return GENESIS;
          throw lstatErr;
        }
      }
      throw err;
    }
    let last = GENESIS;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as Entry)["hash"] !== "string") {
        throw new Error("corrupt log entry: missing hash");
      }
      last = (parsed as Entry)["hash"] as string;
    }
    return last;
  }

  /** Add one entry. Returns null if the log could not be written. */
  append(event: Entry, payload?: unknown, hasPayload = false): Entry | null {
    try {
      return withLock(this.lockPath, () => this.appendHoldingLock(event, payload, hasPayload), true);
    } catch {
      return null;
    }
  }

  /**
   * Run fn while holding this package's log lock, so a check made inside fn and
   * the entry written with appendHoldingLock cannot be split by another writer
   * from this package. Returns { ok: false } if the lock could not be taken.
   */
  withLogLock<T>(fn: () => T, allowReadOnlyDirFallback = false): { ok: true; value: T } | { ok: false; error?: unknown } {
    try {
      return { ok: true, value: withLock(this.lockPath, fn, allowReadOnlyDirFallback) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  /** Add one entry while the caller holds the log lock. Returns null if it could not be written. */
  appendHoldingLock(event: Entry, payload?: unknown, hasPayload = false): Entry | null {
    try {
      const body: Entry = { ...event };
      if (hasPayload) body["payload_sha256"] = payloadDigest(payload);
      const entry: Entry = { ...body };
      if (entry["ts"] === undefined || entry["ts"] === null || entry["ts"] === 0) {
        entry["ts"] = newFloat(Date.now() / 1000);
      }
      assertDirLockOwned(this.lockPath);
      entry["prev"] = this.lastHash();
      entry["hash"] = sha256Hex(canonical(entry));
      assertDirLockOwned(this.lockPath);
      const fd = fs.openSync(this.path, "a");
      try {
        fs.writeSync(fd, pyDumpsSorted(entry) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return entry;
    } catch {
      return null;
    }
  }

  entries(): Entry[] {
    let text: string;
    try {
      text = fs.readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          fs.lstatSync(this.path);
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw lstatErr;
        }
      }
      throw err;
    }
    const out: Entry[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new SyntaxError("log entry is not a JSON object");
      }
      out.push(parsed as Entry);
    }
    return out;
  }

  verify(): VerifyResult {
    return verifyLog(this.path);
  }
}

function newFloat(v: number): PyFloat {
  return new PyFloat(v);
}

export interface VerifyResult {
  ok: boolean;
  firstBadLine: number | null;
  message: string;
}

function plain(value: unknown): unknown {
  // Convert RawNumber tokens back to plain values for field comparisons.
  if (value instanceof RawNumber) return value.isFloat ? Number(value.token) : Number(value.token);
  return value;
}

export type ReadVerifyLogResult =
  | { status: "missing"; verify: VerifyResult }
  | { status: "ok"; verify: VerifyResult; entries: Entry[] }
  | { status: "error"; verify: VerifyResult };

/**
 * Read the log file once, verify its SHA-256 hash chain over that exact text,
 * and return the parsed entries from those same lines. Distinguishes a missing
 * log from an unreadable or broken-link log so callers never mistake an error
 * for an empty log.
 */
export function readAndVerifyLog(logPath: string): ReadVerifyLogResult {
  let text: string;
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      try {
        fs.lstatSync(logPath);
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") {
          return { status: "missing", verify: { ok: false, firstBadLine: null, message: `no log at ${logPath}` } };
        }
      }
      return {
        status: "error",
        verify: { ok: false, firstBadLine: null, message: `cannot read log at ${logPath} (broken link)` },
      };
    }
    return {
      status: "error",
      verify: { ok: false, firstBadLine: null, message: `cannot read log at ${logPath} (${code ?? "error"})` },
    };
  }
  let prev = GENESIS;
  const entries: Entry[] = [];
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const n = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = parsePreservingNumbers(line);
    } catch {
      return { status: "error", verify: { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` } };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { status: "error", verify: { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` } };
    }
    const obj = entry as Record<string, unknown>;
    const claimed = Object.prototype.hasOwnProperty.call(obj, "hash") ? obj["hash"] : undefined;
    delete obj["hash"];
    const prevField = plain(obj["prev"]);
    if (prevField !== prev) {
      return {
        status: "error",
        verify: { ok: false, firstBadLine: n, message: `line ${n}: chain broken (prev hash does not match line before)` },
      };
    }
    if (typeof claimed !== "string" || sha256Hex(canonical(obj)) !== claimed) {
      return {
        status: "error",
        verify: { ok: false, firstBadLine: n, message: `line ${n}: content changed after it was written` },
      };
    }
    let plainEntry: unknown;
    try {
      plainEntry = JSON.parse(line);
    } catch {
      return { status: "error", verify: { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` } };
    }
    if (plainEntry === null || typeof plainEntry !== "object" || Array.isArray(plainEntry)) {
      return { status: "error", verify: { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` } };
    }
    entries.push(plainEntry as Entry);
    prev = claimed;
  }
  return { status: "ok", verify: { ok: true, firstBadLine: null, message: "chain intact" }, entries };
}

/** Check a hash-chained log. Same rules and messages as stop-authority verify(). */
export function verifyLog(logPath: string): VerifyResult {
  return readAndVerifyLog(logPath).verify;
}
