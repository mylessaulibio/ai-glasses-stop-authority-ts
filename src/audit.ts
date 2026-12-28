/**
 * Append-only SHA-256 hash-chained JSON Lines audit log.
 *
 * Same format as stop-authority 0.2.4 (stop_authority/log.py):
 * - the first entry has prev = 64 zeros
 * - each entry's hash is SHA-256 of the canonical JSON of the entry without
 *   its "hash" field (sorted keys, compact separators, Python escaping)
 * - each line is written as Python json.dumps(entry, sort_keys=True)
 *
 * So a log written here passes `stop-authority verify-log`, and a log written
 * by the Python package passes `ai-glasses-stop verify-log` from this package.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonical, parsePreservingNumbers, pyDumpsSorted, RawNumber } from "./canonical.js";

export const GENESIS = "0".repeat(64);

export type Entry = Record<string, unknown>;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Hash of a payload. The log keeps the hash, not the payload. */
export function payloadDigest(payload: unknown): string {
  return sha256Hex(canonical(payload === undefined ? null : payload));
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Cross-process lock using an exclusive lock directory next to the log.
 * Node has no built-in flock, so this coordinates writers from this package.
 * A stale lock older than 30 seconds is removed.
 */
function withLock<T>(lockDir: string, fn: () => T): T {
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const age = Date.now() - fs.statSync(lockDir).mtimeMs;
        if (age > 30000) fs.rmdirSync(lockDir);
      } catch {
        // lock vanished or busy; retry
      }
      if (Date.now() > deadline) throw new Error("could not lock the evidence log in time");
      sleepMs(5);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmdirSync(lockDir); } catch { /* ignore */ }
  }
}

export class AuditLog {
  readonly path: string;

  constructor(logPath: string) {
    this.path = logPath;
    fs.mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
  }

  private lastHash(): string {
    if (!fs.existsSync(this.path)) return GENESIS;
    let last = GENESIS;
    for (const line of fs.readFileSync(this.path, "utf8").split("\n")) {
      if (line.trim()) last = String((JSON.parse(line) as Entry)["hash"]);
    }
    return last;
  }

  /** Add one entry. Returns null if the log could not be written. */
  append(event: Entry, payload?: unknown, hasPayload = false): Entry | null {
    try {
      const body: Entry = { ...event };
      if (hasPayload) body["payload_sha256"] = payloadDigest(payload);
      return withLock(this.path + ".tslock", () => {
        const entry: Entry = { ...body };
        if (entry["ts"] === undefined || entry["ts"] === null || entry["ts"] === 0) {
          entry["ts"] = newFloat(Date.now() / 1000);
        }
        entry["prev"] = this.lastHash();
        entry["hash"] = sha256Hex(canonical(entry));
        const fd = fs.openSync(this.path, "a");
        try {
          fs.writeSync(fd, pyDumpsSorted(entry) + "\n");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        return entry;
      });
    } catch {
      return null;
    }
  }

  entries(): Entry[] {
    try {
      if (!fs.existsSync(this.path)) return [];
      return fs.readFileSync(this.path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Entry);
    } catch {
      return [];
    }
  }

  verify(): VerifyResult {
    return verifyLog(this.path);
  }
}

import { PyFloat } from "./canonical.js";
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

/** Check a hash-chained log. Same rules and messages as stop-authority verify(). */
export function verifyLog(logPath: string): VerifyResult {
  let prev = GENESIS;
  if (!fs.existsSync(logPath)) return { ok: false, firstBadLine: null, message: `no log at ${logPath}` };
  let text: string;
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch {
    return { ok: false, firstBadLine: null, message: `no log at ${logPath}` };
  }
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const n = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = parsePreservingNumbers(line);
    } catch {
      return { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, firstBadLine: n, message: `line ${n}: not valid JSON` };
    }
    const obj = entry as Record<string, unknown>;
    const claimed = Object.prototype.hasOwnProperty.call(obj, "hash") ? obj["hash"] : undefined;
    delete obj["hash"];
    const prevField = plain(obj["prev"]);
    if (prevField !== prev) {
      return { ok: false, firstBadLine: n, message: `line ${n}: chain broken (prev hash does not match line before)` };
    }
    if (sha256Hex(canonical(obj)) !== claimed) {
      return { ok: false, firstBadLine: n, message: `line ${n}: content changed after it was written` };
    }
    prev = claimed as string;
  }
  return { ok: true, firstBadLine: null, message: "chain intact" };
}
