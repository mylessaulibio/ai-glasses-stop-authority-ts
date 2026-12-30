/**
 * Minimal TypeScript port of the stop-authority guard pieces that the
 * glasses controller uses: the kill file, stop markers, kill(), lift(), and guard().
 *
 * A local, fail-closed guard that sits outside the model. Anyone may pull the
 * stop. Only the named stop owner can lift it. If the evidence log cannot be
 * written, the answer is no.
 *
 * Matches Python stop-authority 0.2.5 stop-marker and lift semantics.
 * Cost caps are not part of this port.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { acquireDirLock, assertDirLockOwned, AuditLog, isWinSharingError, LOCK_TIMEOUT_MS, payloadDigest, readAndVerifyLog, sleepMs, WIN_FILE_RETRY_TIMEOUT_MS, winRetryRename } from "./audit.js";
import { pyFloat } from "./canonical.js";

/** lift() errors whose message already describes what happened. */
const describedLiftErrors = new WeakSet<Error>();
const HOLD_ID_RE = /^\d+-\d+-[0-9a-f]{32}$/;
const TEMP_RAND_RE = /^[A-Za-z0-9_-]+$/;

const WIN_INVALID_CHARS = new Set(["*", "?", "|", '"', "<", ">", ":"]);
const WIN_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "COM\u00b9", "COM\u00b2", "COM\u00b3",
  "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  "LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
]);

export function checkAgentId(agentId: string, opts?: { windows?: boolean }): void {
  if (typeof agentId !== "string" || !agentId.trim()) {
    throw new Error("agent_id must be a non-empty name");
  }
  if (
    agentId.includes("/") ||
    agentId.includes("\\") ||
    agentId.includes("\0") ||
    agentId === "." ||
    agentId === ".." ||
    agentId.startsWith("..") ||
    path.basename(agentId) !== agentId
  ) {
    throw new Error("agent_id must be a plain name, with no path separators or '..'");
  }
  const isWin = opts?.windows ?? (process.platform === "win32");
  if (isWin) {
    for (let i = 0; i < agentId.length; i++) {
      const ch = agentId[i];
      if (WIN_INVALID_CHARS.has(ch) || agentId.charCodeAt(i) < 32) {
        throw new Error(
          "agent_id contains characters Windows does not allow in file names (* ? | \" < > : or control characters)",
        );
      }
    }
    if (agentId.endsWith(".") || agentId.endsWith(" ")) {
      throw new Error("agent_id cannot end with a dot or space on Windows");
    }
    const base = agentId.split(".", 1)[0].replace(/ +$/, "").toUpperCase();
    if (WIN_RESERVED_NAMES.has(base)) {
      throw new Error(`agent_id '${agentId}' uses a reserved Windows device name`);
    }
  }
}

function swapCase(s: string): string {
  let out = "";
  for (const ch of s) {
    const lo = ch.toLowerCase();
    const hi = ch.toUpperCase();
    out += ch === lo ? hi : lo;
  }
  return out;
}

function sameFile(a: string, b: string): boolean {
  const sa = fs.statSync(a, { bigint: true });
  const sb = fs.statSync(b, { bigint: true });
  return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0n;
}

/** True when stateDir is on a filesystem that ignores letter case in file names. */
export function isCaseInsensitiveFs(stateDir: string): boolean {
  try {
    for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name.toLowerCase().endsWith(".tmp")) continue;
      const swapped = swapCase(entry.name);
      if (swapped === entry.name) continue;
      const p1 = path.join(stateDir, entry.name);
      const p2 = path.join(stateDir, swapped);
      try {
        return sameFile(p1, p2);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // If p1 itself vanished concurrently, skip it instead of concluding case-sensitivity.
          try {
            fs.lstatSync(p1);
          } catch (lstatErr) {
            if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") continue;
          }
          return false;
        }
        continue;
      }
    }
  } catch {
    // fall through to temp probe
  }
  const tmpName = `.sa-case-a-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = path.join(stateDir, tmpName);
  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.closeSync(fd);
    try {
      const other = path.join(stateDir, swapCase(tmpName));
      try {
        return sameFile(tmpPath, other);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        return process.platform === "win32" || process.platform === "darwin";
      }
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } catch {
    return process.platform === "win32" || process.platform === "darwin";
  }
}

export interface StopDecision {
  allowed: boolean;
  code: string;
  reason: string;
  action: string;
  agentId: string;
  stopOwner: string;
  entryHash: string | null;
}

export type Approver = (action: string, payload: unknown, session: string) => boolean;

export interface StopAuthorityOptions {
  stopOwner: string;
  allow?: Iterable<string>;
  requireApproval?: Iterable<string>;
  approver?: Approver | null;
  backup?: string | null;
  stateDir?: string;
  ownerKeySha256?: string | null;
}

function pyIsoUtc(d: Date): string {
  // Python datetime.isoformat() for UTC: microseconds and +00:00. JS has milliseconds.
  const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  return iso.slice(0, -1) + "000+00:00";
}

export class StopAuthority {
  readonly agentId: string;
  readonly stopOwner: string;
  readonly backup: string | null;
  readonly allow: Set<string>;
  readonly requireApproval: Set<string>;
  readonly approver: Approver | null;
  readonly ownerKeySha256: string | null;
  readonly stateDir: string;
  readonly killFile: string;
  readonly log: AuditLog;
  private readonly caseInsensitive: boolean;
  private readonly agentIdFold: string;

  constructor(agentId: string, opts: StopAuthorityOptions) {
    if (!opts.stopOwner || !opts.stopOwner.trim()) {
      throw new Error("a guard needs a named stop owner; a team or blank is not a name");
    }
    checkAgentId(agentId);
    this.agentId = agentId;
    this.stopOwner = opts.stopOwner;
    this.backup = opts.backup ?? null;
    this.allow = new Set(opts.allow ?? []);
    this.requireApproval = new Set(opts.requireApproval ?? []);
    for (const a of this.requireApproval) this.allow.add(a);
    this.approver = opts.approver ?? null;
    this.ownerKeySha256 = opts.ownerKeySha256 ?? null;
    this.stateDir = opts.stateDir ?? ".stop_authority";
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.caseInsensitive = isCaseInsensitiveFs(this.stateDir);
    this.agentIdFold = this.agentId.toLowerCase();
    this.killFile = path.join(this.stateDir, `${agentId}.kill.json`);
    this.log = new AuditLog(path.join(this.stateDir, `${agentId}.log.jsonl`));
  }

  /** Plain stop marker name (earlier fixed name). While any stop marker is present the agent is stopped. */
  get holdFile(): string {
    return path.join(this.stateDir, `${this.agentId}.stop.hold`);
  }

  /** Separate name from Python's <agent_id>.kill.lock regular file so shared folders never collide. */
  private switchLockDir(): string {
    return path.join(this.stateDir, `${this.agentId}.kill.tslock`);
  }

  /** True if the path exists (including broken symlinks). ENOENT is the only case that counts as absent. */
  private present(file: string): boolean {
    try {
      fs.lstatSync(file);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /**
   * True only for this agent's exact legacy <agent_id>.stop.hold or a per-stop
   * <agent_id>.stop.hold.<ns>-<pid>-<32hex> marker written by kill().
   * Never matches another agent's files (for example bot vs bot.stop.hold.x).
   */
  private sameAgentId(other: unknown): boolean {
    if (typeof other !== "string") return false;
    return this.caseInsensitive ? other.toLowerCase() === this.agentIdFold : other === this.agentId;
  }

  private isHoldMarkerName(name: string): boolean {
    if (this.caseInsensitive) {
      const exactFold = `${this.agentIdFold}.stop.hold`;
      if (name.toLowerCase() === exactFold) return true;
      const dotIdx = name.lastIndexOf(".");
      if (dotIdx <= 0) return false;
      if (name.slice(0, dotIdx).toLowerCase() !== exactFold) return false;
      return HOLD_ID_RE.test(name.slice(dotIdx + 1));
    }
    const exact = `${this.agentId}.stop.hold`;
    if (name === exact) return true;
    const prefix = exact + ".";
    if (!name.startsWith(prefix)) return false;
    return HOLD_ID_RE.test(name.slice(prefix.length));
  }

  /**
   * All stop markers for this agent: exact legacy <agent_id>.stop.hold and
   * per-stop <agent_id>.stop.hold.<id> files whose suffix matches kill()'s format.
   * Throws if the state folder cannot be listed so callers fail closed.
   */
  private listHoldMarkers(): string[] {
    const found: string[] = [];
    for (const name of fs.readdirSync(this.stateDir)) {
      if (this.isHoldMarkerName(name)) found.push(path.join(this.stateDir, name));
    }
    return found;
  }

  /** Any marker means stopped. A folder that cannot be listed counts as stopped. */
  private holdPresent(): boolean {
    try {
      return this.listHoldMarkers().length > 0;
    } catch {
      return true;
    }
  }

  private newStopId(): string {
    const ns = (BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n)).toString().padStart(20, "0");
    return `${ns}-${process.pid}-${randomBytes(16).toString("hex")}`;
  }

  /**
   * Write one uniquely named stop marker immediately with no lock. Best effort.
   * Even if writeSync fails (e.g. ENOSPC), the created file stays on disk so guard() fails closed.
   * Returns true if any marker for this agent is present afterwards.
   */
  private writeHold(file: string, state: Record<string, unknown>): { ok: boolean; error: unknown } {
    try {
      const nonblock = (fs.constants as Record<string, number>).O_NONBLOCK ?? 0;
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | nonblock;
      const fd = fs.openSync(file, flags, 0o666);
      try {
        try {
          fs.writeSync(fd, JSON.stringify(state));
        } catch {
          // Created file still holds the stop
        }
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: err };
    }
  }

  /**
   * Ensure kill.json says killed: true using the newest readable regular marker
   * file so kill.json agrees with the marker and log. Never opens symlinks,
   * directories, or FIFOs.
   */
  private restoreKillFileFromMarkers(markers: string[]): void {
    try {
      if (this.present(this.killFile)) {
        const cur = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
        if (cur !== null && typeof cur === "object" && !Array.isArray(cur) && (cur as Record<string, unknown>).killed === true) return;
      }
    } catch {
      return; // unreadable kill file already fails closed
    }
    let state: Record<string, unknown> = {
      killed: true, by: "unknown", reason: "stop active", scope: ["all"], ts: Date.now() / 1000,
    };
    const sorted = [...markers].sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
    for (const m of sorted) {
      try {
        if (!fs.lstatSync(m).isFile()) continue;
        const data = JSON.parse(fs.readFileSync(m, "utf8"));
        if (data !== null && typeof data === "object" && !Array.isArray(data) && (data as Record<string, unknown>).killed === true) {
          state = data as Record<string, unknown>;
          break;
        }
      } catch {
        continue;
      }
    }
    try {
      this.writeKillFile(state);
    } catch {
      try {
        this.writeStopInPlace(state);
      } catch {
        // the marker still holds
      }
    }
  }

  /** Snapshot current killed: true state before lift() overwrites kill.json. */
  private readPriorKillState(): Record<string, unknown> {
    try {
      if (this.present(this.killFile) && !fs.lstatSync(this.killFile).isSymbolicLink()) {
        const cur = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
        if (cur !== null && typeof cur === "object" && !Array.isArray(cur) && (cur as Record<string, unknown>).killed === true) {
          return cur as Record<string, unknown>;
        }
      }
    } catch {
      // fall through to default stopped state
    }
    return {
      killed: true,
      by: "unknown",
      reason: "lift log write failed; agent stays stopped",
      scope: ["all"],
      ts: Date.now() / 1000,
    };
  }

  /**
   * Restore kill.json to killed: true if the final lift log write fails.
   * Even if both writes fail, kill.json still holds the uncommitted lift_id
   * which fails closed.
   */
  private rollbackKillFile(priorState: Record<string, unknown> | null): void {
    const state = priorState !== null && priorState.killed === true
      ? priorState
      : {
        killed: true,
        by: "unknown",
        reason: "lift log write failed; agent stays stopped",
        scope: ["all"],
        ts: Date.now() / 1000,
      };
    try {
      this.writeKillFile(state);
    } catch {
      try {
        this.writeStopInPlace(state);
      } catch {
        // uncommitted lift_id in kill.json still fails closed
      }
    }
  }

  /**
   * True only for temp files created by this agent's writeKillFile:
   * .<agent_id>.kill.<rand>.tmp where <rand> has no dots.
   */
  private isTempKillName(name: string): boolean {
    if (this.caseInsensitive) {
      if (!name.toLowerCase().endsWith(".tmp")) return false;
      const stem = name.slice(0, -4);
      const dotIdx = stem.lastIndexOf(".");
      if (dotIdx <= 0) return false;
      if (stem.slice(0, dotIdx).toLowerCase() !== `.${this.agentIdFold}.kill`) return false;
      return TEMP_RAND_RE.test(stem.slice(dotIdx + 1));
    }
    const prefix = `.${this.agentId}.kill.`;
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) return false;
    return TEMP_RAND_RE.test(name.slice(prefix.length, -4));
  }

  /** Remove old leftover .<agent_id>.kill.<rand>.tmp regular files from crashed writes. */
  private cleanupStaleTemps(maxAgeMs = 60000): void {
    const cutoff = Date.now() - maxAgeMs;
    try {
      for (const name of fs.readdirSync(this.stateDir)) {
        if (!this.isTempKillName(name)) continue;
        const full = path.join(this.stateDir, name);
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(full);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  /** Write the kill file in one step: temp file, fsync, then rename. A reader never sees half a file. */
  private writeKillFile(state: Record<string, unknown>, retryTimeoutMs = WIN_FILE_RETRY_TIMEOUT_MS): void {
    const dir = path.dirname(this.killFile);
    const rand = `${process.pid}_${randomBytes(6).toString("hex")}`;
    const tmp = path.join(dir, `.${this.agentId}.kill.${rand}.tmp`);
    let mode: number | null = null;
    try {
      mode = fs.statSync(this.killFile).mode & 0o777;
    } catch {
      mode = null;
    }
    if (process.platform === "win32" && mode !== null) {
      // Keep temp file writable on Windows so cleanup unlink never fails.
      mode |= 0o200;
    }
    try {
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode ?? 0o644);
      try {
        if (mode !== null) {
          try { fs.chmodSync(tmp, mode); } catch { /* ignore */ }
        }
        fs.writeSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      winRetryRename(tmp, this.killFile, retryTimeoutMs);
    } catch (err) {
      if (process.platform === "win32") {
        try { fs.chmodSync(tmp, 0o666); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
    this.cleanupStaleTemps();
  }

  /** Last resort for a stop: write the kill file directly when temp+rename cannot be done. */
  private writeStopInPlace(state: Record<string, unknown>, retryTimeoutMs = 250): void {
    const payload = JSON.stringify(state);
    if (process.platform !== "win32") {
      const fd = fs.openSync(this.killFile, "w");
      try {
        fs.writeSync(fd, payload);
        try { fs.fsyncSync(fd); } catch { /* ignore */ }
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    const deadline = Date.now() + Math.max(0, retryTimeoutMs);
    let delay = 5;
    for (;;) {
      try {
        const fd = fs.openSync(this.killFile, "w");
        try {
          fs.writeSync(fd, payload);
          try { fs.fsyncSync(fd); } catch { /* ignore */ }
        } finally {
          fs.closeSync(fd);
        }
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

  /**
   * Remove one stop marker during an authorized lift.
   * On Windows, clears the read-only attribute on regular marker files (never
   * following symlinks) and retries briefly if another program has the file open.
   */
  private unlinkMarker(marker: string, timeoutMs = WIN_FILE_RETRY_TIMEOUT_MS): void {
    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(marker);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      return;
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let delay = 5;
    let clearedRo = false;
    for (;;) {
      try {
        fs.unlinkSync(marker);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if ((code === "EPERM" || code === "EACCES") && !clearedRo) {
          clearedRo = true;
          try {
            const st = fs.lstatSync(marker);
            if (st.isFile() && !(st.mode & 0o200)) {
              fs.chmodSync(marker, st.mode | 0o200);
              continue;
            }
          } catch (lstatErr) {
            if ((lstatErr as NodeJS.ErrnoException).code === "ENOENT") return;
          }
        }
        if (!isWinSharingError(err)) throw err;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const wrapped = new Error(
            `the stop was not lifted: could not remove stop marker ${marker} ` +
            "(another program may have it open, or it is not writable). " +
            `${this.liftStateMessage()} Close the program or fix permissions, then lift again.`,
          ) as NodeJS.ErrnoException;
          wrapped.name = "PermissionError";
          wrapped.code = code ?? "EACCES";
          throw wrapped;
        }
        sleepMs(Math.min(delay, remaining));
        delay = Math.min(delay * 2, 50);
      }
    }
  }

  private killFileSaysStopped(): boolean {
    try {
      const data = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
      return data !== null && typeof data === "object" && !Array.isArray(data)
        && (data as Record<string, unknown>).killed === true;
    } catch {
      return this.present(this.killFile);
    }
  }

  /**
   * What this guard's own log says about the stop.
   * true: the latest stop or lift for this agent is a stop, or expectedLiftId
   *   was given and is not yet recorded as the latest lift entry in the log.
   * false: it is an owner lift (matching expectedLiftId when given).
   * null: the log has neither (and expectedLiftId is null), or there is no log.
   * A log that exists but cannot be read or fails verification counts as stopped.
   */
  private parseLogStopState(p: string, expectedLiftId: string | null): { verified: boolean; stopped: boolean | null } {
    const res = readAndVerifyLog(p);
    if (res.status === "missing") {
      return { verified: true, stopped: expectedLiftId !== null ? true : null };
    }
    if (res.status === "error") {
      return { verified: false, stopped: true };
    }
    let lastEvent: unknown = null;
    let lastLiftId: unknown = null;
    for (const e of res.entries) {
      if (this.sameAgentId(e["agent_id"]) && (e["event"] === "stop" || e["event"] === "lift")) {
        lastEvent = e["event"];
        lastLiftId = e["lift_id"];
      }
    }
    if (expectedLiftId !== null) {
      return { verified: true, stopped: !(lastEvent === "lift" && lastLiftId === expectedLiftId) };
    }
    return { verified: true, stopped: lastEvent === null ? null : lastEvent === "stop" };
  }

  private logStopState(expectedLiftId: string | null = null): boolean | null {
    try {
      const p = this.log.path;
      if (!this.present(p)) {
        return expectedLiftId !== null ? true : null;
      }
      if (!fs.existsSync(p)) {
        // Dangling symlink is not "no log"
        return true;
      }
      if (!fs.statSync(p).isFile()) return true;
      // Fast lock-free check: if the hash chain verifies, the snapshot is complete
      // and we never block isKilled() on a held log lock. Only if verification
      // fails (possibly a torn read during a concurrent write) do we retry under
      // the log lock.
      const fast = this.parseLogStopState(p, expectedLiftId);
      if (fast.verified) return fast.stopped;
      const locked = this.log.withLogLock(() => this.parseLogStopState(p, expectedLiftId).stopped, true);
      if (!locked.ok) return true;
      return locked.value;
    } catch {
      return true;
    }
  }

  /**
   * Fast O(1) stat of the log file taken right after lift() acquires the switch
   * lock and immediately before snapshotting markers.
   */
  private statLogSnapshot(): { existed: boolean; broken: boolean; notFile: boolean; size: number; dev: bigint; ino: bigint } {
    const p = this.log.path;
    try {
      fs.lstatSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { existed: false, broken: false, notFile: false, size: 0, dev: 0n, ino: 0n };
      }
      return { existed: true, broken: false, notFile: true, size: 0, dev: 0n, ino: 0n };
    }
    try {
      const st = fs.statSync(p, { bigint: true });
      if (!st.isFile()) {
        return { existed: true, broken: false, notFile: true, size: 0, dev: 0n, ino: 0n };
      }
      return { existed: true, broken: false, notFile: false, size: Number(st.size), dev: st.dev, ino: st.ino };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { existed: true, broken: true, notFile: false, size: 0, dev: 0n, ino: 0n };
      }
      return { existed: true, broken: false, notFile: true, size: 0, dev: 0n, ino: 0n };
    }
  }

  /**
   * One-pass locked log check after the marker snapshot. Refuses if the log was
   * damaged, truncated, replaced, or vanished since snap. Counts this agent's
   * stop entries only in complete lines ending at or before snap.size, so any
   * stop written past snap.size (including a line straddling snap.size) is
   * treated as newer and supersedes the lift.
   */
  private inspectLogForLift(snap: {
    existed: boolean;
    broken: boolean;
    notFile: boolean;
    size: number;
    dev: bigint;
    ino: bigint;
  }): { problem: string | null; stopCount: number } {
    const p = this.log.path;
    try {
      if (snap.broken) return { problem: "it is a broken link", stopCount: 0 };
      if (snap.notFile) return { problem: "it is not a file", stopCount: 0 };
      if (!this.present(p)) {
        if (snap.existed) return { problem: "it disappeared during lift", stopCount: 0 };
        return { problem: null, stopCount: 0 };
      }
      if (!fs.existsSync(p)) return { problem: "it is a broken link", stopCount: 0 };
      const curSt = fs.statSync(p, { bigint: true });
      if (!curSt.isFile()) return { problem: "it is not a file", stopCount: 0 };
      const locked = this.log.withLogLock(() => {
        let stNow: fs.BigIntStats;
        try {
          stNow = fs.statSync(p, { bigint: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            return snap.existed
              ? { problem: "it disappeared during lift", stopCount: 0 }
              : { problem: null, stopCount: 0 };
          }
          throw err;
        }
        if (!stNow.isFile()) return { problem: "it is not a file", stopCount: 0 };
        if (snap.existed) {
          if (Number(stNow.size) < snap.size) {
            return { problem: "it was truncated during lift", stopCount: 0 };
          }
          if (snap.ino !== 0n && (stNow.ino !== snap.ino || stNow.dev !== snap.dev)) {
            return { problem: "it was replaced during lift", stopCount: 0 };
          }
        }
        const res = readAndVerifyLog(p);
        if (res.status === "missing") {
          return snap.existed
            ? { problem: "it disappeared during lift", stopCount: 0 }
            : { problem: null, stopCount: 0 };
        }
        if (res.status === "error") {
          return { problem: `its hash chain does not verify (${res.verify.message})`, stopCount: 0 };
        }
        const fd = fs.openSync(p, "a");
        fs.closeSync(fd);
        // Count stops only in complete lines whose byte end offset is <= snap.size.
        let stopCount = 0;
        if (snap.existed && snap.size > 0) {
          const raw = fs.readFileSync(p);
          let lineStart = 0;
          while (lineStart < raw.length && lineStart < snap.size) {
            const nlIdx = raw.indexOf(0x0a, lineStart);
            const lineEnd = nlIdx === -1 ? raw.length : nlIdx + 1;
            if (lineEnd > snap.size) {
              // Half-written line straddling snap.size counts as newer.
              break;
            }
            const lineText = raw.subarray(lineStart, nlIdx === -1 ? raw.length : nlIdx).toString("utf8").trim();
            if (lineText.length > 0) {
              const e = JSON.parse(lineText) as Record<string, unknown>;
              if (this.sameAgentId(e["agent_id"]) && e["event"] === "stop") stopCount += 1;
            }
            lineStart = lineEnd;
          }
        }
        return { problem: null, stopCount };
      }, true);
      if (!locked.ok) {
        const name = locked.error instanceof Error ? locked.error.constructor.name : "Error";
        return { problem: `it cannot be read or written (${name})`, stopCount: 0 };
      }
      return locked.value;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && !this.present(p) && !snap.existed) {
        return { problem: null, stopCount: 0 };
      }
      return { problem: `it cannot be read or written (${err instanceof Error ? err.constructor.name : "Error"})`, stopCount: 0 };
    }
  }

  /**
   * The kill switch state. The kill file alone is not trusted to say "not stopped".
   * The stop marker and the guard's own log are checked too, and a stop with no
   * owner lift after it keeps the agent stopped. Only an owner lift removes the marker.
   */
  killState(): Record<string, unknown> {
    if (!this.present(this.killFile)) {
      if (this.holdPresent()) return { killed: true, by: "unknown", reason: "stop active" };
      if (this.logStopState() === true) {
        return { killed: true, by: "unknown", reason: "kill state missing after a stop" };
      }
      return { killed: false };
    }
    let state: Record<string, unknown>;
    try {
      const data = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
      if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("bad kill state");
      state = data as Record<string, unknown>;
    } catch {
      return { killed: true, by: "unknown", reason: "kill state unreadable" };
    }
    const killed = state.killed;
    if (killed === true) return state;
    if (this.holdPresent()) return { killed: true, by: "unknown", reason: "stop active" };
    if (killed === false) {
      let liftId: string | null = null;
      if (Object.prototype.hasOwnProperty.call(state, "lift_id")) {
        if (typeof state.lift_id !== "string" || state.lift_id.length === 0) {
          return { killed: true, by: "unknown", reason: "kill state unreadable" };
        }
        liftId = state.lift_id;
      }
      if (this.logStopState(liftId) === true) {
        return { killed: true, by: "unknown", reason: "kill state cleared without an owner lift" };
      }
      return state;
    }
    // killed missing, or not true or false (0, null, ""): not a state this guard writes.
    return { killed: true, by: "unknown", reason: "kill state unreadable" };
  }

  isKilled(): boolean {
    return Boolean(this.killState().killed);
  }

  /** Try the switch lock for at most waitMs (default 500 ms). Never blocks or throws for kill(). */
  private trySwitchLock(waitMs = 500): (() => void) | null {
    try {
      return acquireDirLock(this.switchLockDir(), { timeoutMs: waitMs, allowReentrant: false });
    } catch {
      return null;
    }
  }

  private newHoldPath(): string {
    return path.join(this.stateDir, `${this.agentId}.stop.hold.${this.newStopId()}`);
  }

  kill(by: string, reason = "", scope: string[] = ["all"]): void {
    const now = new Date();
    const killStartMs = now.getTime();
    const state = { killed: true, by, reason, scope, ts: killStartMs / 1000 };
    const markerPath = this.newHoldPath();
    let oldMarkers: string[] = [];
    try {
      oldMarkers = this.listHoldMarkers();
    } catch {
      oldMarkers = [];
    }
    // 1. Take effect at once, with no lock, through a new marker that no lift
    //    already under way saw when it started. If the unique name fails (for
    //    example a long path on Windows), fall back to the shorter legacy marker.
    const unique1 = this.writeHold(markerPath, state);
    let fallbackOk = false;
    if (!unique1.ok) {
      fallbackOk = this.writeHold(this.holdFile, state).ok;
    }
    // 2. Try the kill switch lock for at most 0.5 s so kill() is never blocked
    //    by a stuck or re-entrant lift.
    const releaseSwitch = this.trySwitchLock(500);
    let written = true;
    let failure: unknown = null;
    let confirmPath = markerPath;
    let confirmOk = false;
    let markerErr: unknown = unique1.error;
    let logEntry: Record<string, unknown> | null = null;
    let failMarkerOk = false;
    try {
      // 3. Record the stop in the kill file, in one step if possible, else directly.
      //    Even if both fail, continue so the marker and log still record the stop.
      try {
        this.writeKillFile(state, 250);
      } catch {
        try {
          this.writeStopInPlace(state, 250);
        } catch (err) {
          written = false;
          failure = err;
        }
      }
      // 4. Write a FRESH unique marker (not reusing step 1's name) so a lift that
      //    snapshotted step 1's marker cannot unlink this confirmation marker.
      confirmPath = this.newHoldPath();
      const u4 = this.writeHold(confirmPath, state);
      if (u4.ok) {
        confirmOk = true;
        markerErr = null;
      } else {
        if (!markerErr) markerErr = u4.error;
        if (this.writeHold(this.holdFile, state).ok) fallbackOk = true;
      }
      // 5. Record the stop in the hash-chained log.
      logEntry = this.log.append({
        event: "stop",
        agent_id: this.agentId,
        by,
        stop_at: pyIsoUtc(now),
        scope,
        reason,
      });
      // 5b. After the log write (whether it succeeded or failed), if we did not
      //     hold the switch lock or any earlier step failed, write one more FRESH
      //     unique marker as our last state change so any lift that snapshotted
      //     earlier markers still sees a marker it never snapshotted.
      if (releaseSwitch === null || !written || !unique1.ok || !confirmOk || logEntry === null) {
        const finalPath = this.newHoldPath();
        const uFinal = this.writeHold(finalPath, state);
        if (uFinal.ok) {
          failMarkerOk = true;
          confirmPath = finalPath;
        } else if (this.writeHold(this.holdFile, state).ok) {
          fallbackOk = true;
        }
      }
      // 6. Under the switch lock, prune our own step-1 marker (now superseded by
      //    confirmPath) and markers clearly older than this kill (at least 5 s old)
      //    so another kill() still in progress never loses its fresh marker.
      if (releaseSwitch !== null && (confirmOk || failMarkerOk) && this.present(confirmPath)) {
        if (markerPath !== confirmPath) {
          try { fs.unlinkSync(markerPath); } catch { /* ignore */ }
        }
        const pruneCutoff = killStartMs - 5000;
        for (const old of oldMarkers) {
          if (old === confirmPath || old === markerPath) continue;
          try {
            const st = fs.lstatSync(old);
            if (st.isFile() && st.mtimeMs < pruneCutoff) {
              fs.unlinkSync(old);
            }
          } catch {
            // ignore
          }
        }
      }
    } finally {
      if (releaseSwitch !== null) releaseSwitch();
    }
    // If nothing could record the stop, raise the original error, as before.
    const anyUnique = unique1.ok || confirmOk || failMarkerOk;
    const anyMarker = anyUnique || fallbackOk || this.holdPresent();
    if (!written && !anyMarker && !this.killFileSaysStopped() && this.logStopState() !== true) {
      throw failure;
    }
    if (!anyUnique && !fallbackOk && releaseSwitch === null) {
      const detail = markerErr instanceof Error ? markerErr.message : String(markerErr ?? "unknown error");
      let record: string;
      if (written && logEntry !== null) {
        record = "the stop was written to the kill file and log, verify the agent is stopped";
      } else if (written) {
        record = "the stop was written to the kill file, but the log write did not complete; the agent may not be stopped";
      } else if (logEntry !== null) {
        record = "the stop was written to the log, but the kill file write did not complete; verify the agent is stopped";
      } else {
        record = "neither the kill file write nor the log write completed; the agent may not be stopped";
      }
      throw new Error(
        `could not create stop marker (${detail}) while the kill switch lock was busy; ` + record,
      );
    }
    if (!confirmOk && !failMarkerOk && releaseSwitch === null && logEntry === null) {
      const detail = markerErr instanceof Error ? markerErr.message : String(markerErr ?? "unknown error");
      const markers: string[] = [];
      if (unique1.ok) markers.push("the first unique stop marker");
      if (fallbackOk) markers.push(`the fallback stop marker ${path.basename(this.holdFile)}`);
      const markerText = markers.length > 0 ? `this call wrote ${markers.join(" and ")}` : "this call wrote no stop marker";
      const killText = written ? "the stop was written to the kill file" : "the kill file write did not complete";
      throw new Error(
        `could not create a unique stop marker (${detail}) and could not write the stop log while the kill switch lock was busy; ` +
        `${markerText}, but no later unique stop marker; ${killText}; the agent may not be stopped`,
      );
    }
  }

  /**
   * Under the log lock, re-check for any surviving stop marker and append
   * either "lift_superseded" or "lift". Returns true if superseded, false if lifted.
   */
  private countAgentStopsUnlocked(): number {
    const res = readAndVerifyLog(this.log.path);
    if (res.status === "missing") return 0;
    if (res.status === "error") throw new Error(res.verify.message);
    let count = 0;
    for (const e of res.entries) {
      if (this.sameAgentId(e["agent_id"]) && e["event"] === "stop") count += 1;
    }
    return count;
  }

  private appendLiftEntry(
    by: string,
    reason: string,
    opts: { liftId?: string; forceSuperseded?: boolean; priorKillState: Record<string, unknown>; seenStopCount?: number },
  ): boolean {
    let recheckFailed = false;
    const locked = this.log.withLogLock(() => {
      let remaining: string[];
      let logStopArrived = false;
      try {
        remaining = this.listHoldMarkers();
        if (opts.seenStopCount !== undefined) {
          logStopArrived = this.countAgentStopsUnlocked() > opts.seenStopCount;
        }
      } catch (err) {
        recheckFailed = true;
        this.rollbackKillFile(opts.priorKillState);
        throw err;
      }
      if (opts.forceSuperseded || remaining.length > 0 || logStopArrived) {
        if (remaining.length > 0) this.restoreKillFileFromMarkers(remaining);
        else this.rollbackKillFile(opts.priorKillState);
        const entry = this.log.appendHoldingLock({
          event: "lift_superseded",
          agent_id: this.agentId,
          by,
          reason,
          detail: "newer stop arrived during lift; agent stays stopped",
        });
        if (entry === null) {
          throw this.describedLiftError(this.liftLogFailureText(opts.liftId, "lift_superseded"));
        }
        return true;
      }
      const event: Record<string, unknown> = {
        event: "lift",
        agent_id: this.agentId,
        by,
        reason,
      };
      if (opts.liftId !== undefined) event.lift_id = opts.liftId;
      const entry = this.log.appendHoldingLock(event);
      if (entry === null) {
        this.rollbackKillFile(opts.priorKillState);
        throw this.describedLiftError(this.liftLogFailureText(opts.liftId, "the lift"));
      }
      return false;
    });
    if (!locked.ok) {
      if (locked.error instanceof Error && (describedLiftErrors.has(locked.error) || locked.error.message.startsWith("the stop was not lifted:"))) {
        throw locked.error;
      }
      this.rollbackKillFile(opts.priorKillState);
      const detail = locked.error instanceof Error ? ` (${locked.error.constructor.name}: ${locked.error.message})` : "";
      throw new Error(this.liftLogFailureText(opts.liftId, "the lift", detail, recheckFailed));
    }
    return locked.value;
  }

  private describedLiftError(message: string): Error {
    const err = new Error(message);
    describedLiftErrors.add(err);
    return err;
  }

  private liftUnchangedPrefix(): string {
    try {
      return this.isKilled() ? "The agent stays stopped" : "The agent is not stopped";
    } catch {
      return "The agent may not be stopped";
    }
  }

  private liftStateMessage(): string {
    return `${this.liftUnchangedPrefix()}.`;
  }

  /** Only changes the error text, using the log and the current state. */
  private liftLogFailureText(liftId: string | undefined, what: string, detail = "", recheckFailed = false): string {
    let recorded = false;
    if (liftId !== undefined) {
      try {
        const res = readAndVerifyLog(this.log.path);
        recorded = res.status === "ok" && res.entries.some(
          (e) => e["event"] === "lift" && e["lift_id"] === liftId && this.sameAgentId(e["agent_id"]),
        );
      } catch {
        recorded = false;
      }
    }
    let state = "The agent may not be stopped.";
    let stopped = false;
    try {
      stopped = this.isKilled();
      state = stopped ? "The agent stays stopped." : "The agent is not stopped.";
    } catch {
      // Keep the warning.
    }
    if (recorded) {
      let kill = "The kill file does not record a stopped state.";
      try {
        const data = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
        if (data !== null && typeof data === "object" && data.killed === true) kill = "The kill file says the agent is stopped.";
      } catch {
        kill = "The kill file is missing or cannot be read.";
      }
      return `${stopped ? "the stop was not lifted: " : "lift() did not complete: "}` +
        `the lift entry is in ${this.log.path}, but lift() did not finish writing it${detail}. ` +
        `${kill} ${state} Check isKilled() and pull the stop again if needed.`;
    }
    if (recheckFailed) {
      return `the stop was not lifted: could not check for a newer stop${detail}, and no lift entry was written to ${this.log.path}. ` +
        `${state} Fix the log or disk issue, then lift again.`;
    }
    return `the stop was not lifted: could not write ${what} to ${this.log.path}${detail}. ` +
      `${state} Fix the log or disk issue, then lift again.`;
  }

  /**
   * Only the named stop owner can lift the stop.
   * Returns true if the stop was lifted, or false if a newer stop arrived during
   * the lift (in which case the agent stays stopped and the log records lift_superseded).
   */
  lift(by: string, reason = "", ownerKey: string | null = null): boolean {
    if (by !== this.stopOwner) {
      this.log.append({ event: "lift_refused", agent_id: this.agentId, by, reason: "only the stop owner can lift" });
      const err = new Error(`only the stop owner (${this.stopOwner}) can lift the stop`);
      err.name = "PermissionError";
      throw err;
    }
    if (this.ownerKeySha256 !== null) {
      const given = createHash("sha256").update(ownerKey ?? "", "utf8").digest("hex");
      const a = Buffer.from(given, "hex");
      const b = Buffer.from(this.ownerKeySha256, "hex");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        this.log.append({ event: "lift_refused", agent_id: this.agentId, by, reason: "owner key did not match" });
        const err = new Error("owner key did not match");
        err.name = "PermissionError";
        throw err;
      }
    }
    let release: (() => void) | null = null;
    try {
      release = acquireDirLock(this.switchLockDir(), { timeoutMs: LOCK_TIMEOUT_MS, allowReentrant: true });
    } catch (err) {
      const detail = err instanceof Error ? ` (${err.constructor.name}: ${err.message})` : "";
      throw new Error(
        `the stop was not lifted: could not lock the kill switch in ${this.stateDir}${detail}. ` +
        `${this.liftUnchangedPrefix()}, and nothing was changed.`,
      );
    }
    if (release === null) {
      throw new Error(`the stop was not lifted: could not lock the kill switch in time. ${this.liftUnchangedPrefix()}, and nothing was changed.`);
    }
    try {
      // 1a. Record the log's byte size (fast stat, no parsing) and immediately
      //     snapshot the exact markers present. Nothing slow goes before this
      //     snapshot; this is where the lift begins.
      const logSnap = this.statLogSnapshot();
      let seen: string[];
      try {
        seen = this.listHoldMarkers();
      } catch (err) {
        throw new Error(
          `the stop was not lifted: the state folder ${this.stateDir} cannot be listed ` +
          `(${err instanceof Error ? err.constructor.name : "Error"}). ${this.liftUnchangedPrefix()}, and nothing was changed.`,
        );
      }
      // 1b. One-pass log check: refuses damaged, truncated, replaced, or vanished
      //     logs with nothing changed, and counts this agent's stops only in
      //     complete lines ending at or before logSnap.size.
      const { problem, stopCount: seenStopCount } = this.inspectLogForLift(logSnap);
      if (problem !== null) {
        throw new Error(
          `the stop was not lifted: the guard log ${this.log.path} is damaged because ${problem}. ` +
          `${this.liftUnchangedPrefix()}, and nothing was changed. To recover, copy the damaged log ` +
          "somewhere safe as evidence, put back a good copy of the log from before the damage, then lift again.",
        );
      }
      // 2. Refuse directory markers before changing any file.
      const sortedSeen = [...seen].sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
      for (const marker of sortedSeen) {
        let st: fs.Stats;
        try {
          st = fs.lstatSync(marker);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        if (st.isDirectory()) {
          const err = new Error(
            `the stop was not lifted: stop marker ${marker} is a directory, not a file. ` +
            `${this.liftUnchangedPrefix()}, and nothing was changed. Inspect and remove that directory, then lift again.`,
          ) as NodeJS.ErrnoException;
          err.code = "EISDIR";
          throw err;
        }
      }
      const priorKillState = this.readPriorKillState();
      // 3. If the stop is held only by markers (no killed: true in kill.json),
      //    persist killed: true in kill.json before removing markers so there is
      //    no moment where the agent reads as allowed if unlink fails.
      if (seen.length > 0) {
        this.restoreKillFileFromMarkers(seen);
      }
      // 4. Remove only the exact markers snapshotted in step 1.
      //    If this lift lost the switch lock, stop here and change nothing more.
      try {
        assertDirLockOwned(this.switchLockDir());
      } catch (err) {
        const detail = err instanceof Error ? ` (${err.message})` : "";
        throw new Error(
          `the stop was not lifted: this lift no longer holds the kill switch lock in ${this.stateDir}${detail}. ` +
          `${this.liftUnchangedPrefix()}, and no stop marker was removed.`,
        );
      }
      for (const marker of seen) {
        this.unlinkMarker(marker);
      }
      // 5. Check for any newer marker created after step 1 before writing kill.json.
      let remaining = this.listHoldMarkers();
      if (remaining.length > 0) {
        this.appendLiftEntry(by, reason, { forceSuperseded: true, priorKillState, seenStopCount });
        return false;
      }
      // 6. Write kill.json with killed: false and a unique lift_id BEFORE appending
      //    "lift" to the log. Until that lift_id is recorded in the log, guard()
      //    and isKilled() still treat the agent as stopped.
      assertDirLockOwned(this.switchLockDir());
      const liftId = randomBytes(16).toString("hex");
      try {
        this.writeKillFile({
          killed: false,
          lifted_by: by,
          reason,
          ts: Date.now() / 1000,
          lift_id: liftId,
        });
      } catch (err) {
        if (process.platform === "win32" && isWinSharingError(err)) {
          const wrapped = new Error(
            `the stop was not lifted: could not replace kill file ${this.killFile} ` +
            "(another program may have it open, or it is read-only). " +
            `${this.liftStateMessage()} Close the program or fix permissions, then lift again.`,
          ) as NodeJS.ErrnoException;
          wrapped.name = "PermissionError";
          wrapped.code = (err as NodeJS.ErrnoException).code ?? "EACCES";
          throw wrapped;
        }
        throw err;
      }
      // 7. Under the log lock, re-check for any marker or stop log entry that arrived
      //    since step 1 and append either "lift_superseded" or "lift".
      const superseded = this.appendLiftEntry(by, reason, { liftId, priorKillState, seenStopCount });
      if (superseded) return false;
      // 8. Final check in case a stop arrived right after the log lock was released.
      remaining = this.listHoldMarkers();
      if (remaining.length > 0) {
        this.restoreKillFileFromMarkers(remaining);
        return false;
      }
      return true;
    } finally {
      release();
    }
  }

  private decide(action: string, payload: unknown, session: string): [boolean, string, string] {
    const state = this.killState();
    if (state.killed) {
      const reason = `stopped by ${state.by ?? "unknown"}: ${state.reason ?? ""}`.trim();
      return [false, "stopped", reason];
    }
    if (!this.allow.has(action)) return [false, "not_allowed", `'${action}' is not on the allowlist for ${this.agentId}`];
    if (this.requireApproval.has(action)) {
      if (this.approver === null) return [false, "no_approver", `'${action}' needs approval and no approver is set`];
      let ok = false;
      try {
        ok = this.approver(action, payload, session) === true;
      } catch (err) {
        return [false, "approval_error", `approver failed: ${(err as Error).constructor.name}`];
      }
      if (!ok) return [false, "approval_denied", `'${action}' was not approved`];
      return [true, "approved", `'${action}' approved`];
    }
    return [true, "allowed", `'${action}' is on the allowlist`];
  }

  private recheckStop(): [string, string] | null {
    const state = this.killState();
    if (state.killed) {
      return ["stopped", `stopped by ${state.by ?? "unknown"}: ${state.reason ?? ""}`.trim()];
    }
    return null;
  }

  guard(action: string, payload: unknown = null, session = ""): StopDecision {
    let allowed: boolean;
    let code: string;
    let reason: string;
    try {
      [allowed, code, reason] = this.decide(action, payload, session);
    } catch (err) {
      allowed = false;
      code = "guard_error";
      reason = `guard failed closed: ${(err as Error).constructor.name}`;
    }
    if (allowed) {
      const stopped = this.recheckStop();
      if (stopped !== null) [code, reason] = stopped, (allowed = false);
    }
    const body = {
      event: "decision",
      agent_id: this.agentId,
      action,
      allowed,
      code,
      reason,
      session,
      payload_sha256: payloadDigest(payload),
      stop_owner: this.stopOwner,
    };
    let entryHash: string | null = null;
    const entry = this.log.append(body);
    if (entry === null) {
      allowed = false;
      code = "log_error";
      reason = "evidence log could not be written; no record, no action";
    } else {
      entryHash = String(entry.hash);
    }
    return { allowed, code, reason, action, agentId: this.agentId, stopOwner: this.stopOwner, entryHash };
  }
}

export { pyFloat };
