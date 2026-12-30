/**
 * Three-state machine for AI glasses: ACTIVE, CAPTURE_PAUSED, HARD_STOP.
 *
 * The state lives in a small JSON file outside the model and outside the agent.
 * Anyone may move toward more restriction (pause capture, hard stop). Only the
 * named stop owner may move toward less restriction (resume capture, lift).
 * A state file that is unreadable or holds an unknown value counts as HARD_STOP.
 */
import fs from "node:fs";
import path from "node:path";
import { winRetryRename } from "./audit.js";
import { pyFloat, pyDumpsSorted } from "./canonical.js";

export type GlassesState = "ACTIVE" | "CAPTURE_PAUSED" | "HARD_STOP";
export type GlassesEvent = "pause_capture" | "resume_capture" | "hard_stop" | "lift";

export const STATES: readonly GlassesState[] = ["ACTIVE", "CAPTURE_PAUSED", "HARD_STOP"];
export const EVENTS: readonly GlassesEvent[] = ["pause_capture", "resume_capture", "hard_stop", "lift"];

export interface StateRecord {
  state: GlassesState | null;
  beforeHardStop: string | null;
  changedBy: string;
  reason: string;
  ts: number;
  readable: boolean;
  missing: boolean;
  problem: string;
}

/** Write JSON to a temp file in the same folder, then replace the target. */
export function atomicWriteJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, pyDumpsSorted(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    winRetryRename(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export class StateStore {
  constructor(public readonly path: string) {}

  read(): StateRecord {
    const base: StateRecord = { state: null, beforeHardStop: null, changedBy: "", reason: "", ts: 0,
      readable: true, missing: false, problem: "" };
    if (!fs.existsSync(this.path)) {
      try {
        fs.lstatSync(this.path);
        return { ...base, readable: false, problem: "state file unreadable: broken link" };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { ...base, missing: true, problem: "state file missing" };
        }
        return { ...base, readable: false, problem: `state file unreadable: ${(err as Error).constructor.name}` };
      }
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.path, "utf8"));
      if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("state file is not an object");
      const state = data.state;
      if (!STATES.includes(state)) throw new Error("unknown state");
      const before = data.before_hard_stop ?? null;
      if (before !== null && before !== "ACTIVE" && before !== "CAPTURE_PAUSED") {
        throw new Error("unknown state before the hard stop");
      }
      return {
        ...base,
        state,
        beforeHardStop: before,
        changedBy: String(data.changed_by ?? ""),
        reason: String(data.reason ?? ""),
        ts: Number(data.ts ?? 0) || 0,
      };
    } catch (err) {
      const name = err instanceof SyntaxError ? "JSONDecodeError" : (err as Error).constructor.name;
      return { ...base, readable: false, problem: `state file unreadable: ${name}` };
    }
  }

  write(state: GlassesState, by: string, reason = "", beforeHardStop: string | null = null): void {
    atomicWriteJson(this.path, {
      state,
      before_hard_stop: beforeHardStop,
      changed_by: by,
      reason,
      ts: pyFloat(Date.now() / 1000),
    });
  }
}
