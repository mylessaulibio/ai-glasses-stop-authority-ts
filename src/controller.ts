/**
 * GlassesStopController: one gate for capture, consent and agent actions.
 *
 * Every capture request and every agent action goes through this controller.
 * Anything that is not a clear yes is a no, and every decision is written to
 * the shared hash-chained log. If the log cannot be written, the answer is no.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { AuditLog } from "./audit.js";
import { CAPTURE_KINDS, ConsentStore } from "./consent.js";
import { pyFloat } from "./canonical.js";
import { GlassesState, StateStore, atomicWriteJson } from "./states.js";
import { Approver, StopAuthority, StopDecision } from "./stopAuthority.js";

export const CONFIG_FILE = "glasses-config.json";
export const DEFAULT_CAPTURE_ACTIONS = ["capture_photo", "start_recording", "record_audio", "upload_media"] as const;

export interface GlassesDecision {
  allowed: boolean;
  code: string;
  reason: string;
  kindOrAction: string;
  state: string;
  entryHash: string | null;
  upstream: StopDecision | null;
}

export interface ControllerOptions {
  stopOwner: string;
  allow?: Iterable<string>;
  requireApproval?: Iterable<string>;
  approver?: Approver | null;
  backup?: string | null;
  stateDir?: string;
  ownerKeySha256?: string | null;
  captureActions?: Iterable<string>;
}

function decision(allowed: boolean, code: string, reason: string, kindOrAction: string, state: string,
                  entryHash: string | null = null, upstream: StopDecision | null = null): GlassesDecision {
  return { allowed, code, reason, kindOrAction, state, entryHash, upstream };
}

function errName(err: unknown): string {
  return err instanceof Error ? err.constructor.name : "Error";
}

export class GlassesStopController {
  readonly agentId: string;
  readonly stopOwner: string;
  readonly stateDir: string;
  readonly captureActions: Set<string>;
  readonly stopAuthority: StopAuthority;
  readonly logPath: string;
  readonly audit: AuditLog;
  readonly states: StateStore;
  readonly consent: ConsentStore;

  constructor(agentId: string, opts: ControllerOptions) {
    if (!agentId || !String(agentId).trim()) throw new Error("agent_id is required");
    this.agentId = agentId;
    this.stopOwner = opts.stopOwner;
    this.stateDir = opts.stateDir ?? ".glasses_stop";
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.captureActions = new Set(opts.captureActions ?? DEFAULT_CAPTURE_ACTIONS);
    this.stopAuthority = new StopAuthority(agentId, {
      stopOwner: opts.stopOwner,
      allow: opts.allow,
      requireApproval: opts.requireApproval,
      approver: opts.approver,
      backup: opts.backup,
      stateDir: this.stateDir,
      ownerKeySha256: opts.ownerKeySha256,
    });
    this.logPath = path.join(this.stateDir, `${agentId}.log.jsonl`);
    this.audit = new AuditLog(this.logPath);
    this.states = new StateStore(path.join(this.stateDir, "glasses-state.json"));
    this.consent = new ConsentStore(path.join(this.stateDir, "consent.json"));
    this.writeConfig();

    const rec = this.states.read();
    if (rec.missing) {
      try {
        this.states.write("ACTIVE", "system", "first run");
        this.log("glasses_state_change", undefined, false, { state: "ACTIVE", by: "system", reason: "first run", previous: null });
      } catch {
        // if it cannot be written, reads fail closed later
      }
    }
  }

  private writeConfig(): void {
    try {
      atomicWriteJson(path.join(this.stateDir, CONFIG_FILE), {
        agent_id: this.agentId,
        stop_owner: this.stopOwner,
        capture_actions: [...this.captureActions].sort(),
      });
    } catch {
      // config is informational
    }
  }

  private log(event: string, payload: unknown, hasPayload: boolean, fields: Record<string, unknown>): string | null {
    const body: Record<string, unknown> = { event, agent_id: this.agentId, stop_owner: this.stopOwner, ...fields };
    const entry = this.audit.append(body, payload, hasPayload);
    return entry ? String(entry.hash) : null;
  }

  private readState(): [GlassesState | null, boolean, string] {
    const rec = this.states.read();
    if (rec.missing) return [null, false, "state file missing"];
    if (!rec.readable || rec.state === null) return [null, false, rec.problem];
    return [rec.state, true, ""];
  }

  private killed(): boolean {
    try {
      return Boolean(this.stopAuthority.isKilled());
    } catch {
      return true;
    }
  }

  get state(): GlassesState {
    const [state, readable] = this.readState();
    if (!readable) return "HARD_STOP";
    if (this.killed()) return "HARD_STOP";
    return state as GlassesState;
  }

  status(): Record<string, unknown> {
    const [state, readable, problem] = this.readState();
    return {
      agent_id: this.agentId,
      stop_owner: this.stopOwner,
      state: this.state,
      state_file_readable: readable,
      problem,
      stop_authority_killed: this.killed(),
      consent: this.consent.snapshot(),
      log: this.logPath,
    };
  }

  pauseCapture(by: string, reason = ""): GlassesDecision {
    const [state, readable, problem] = this.readState();
    if (!readable) {
      const h = this.log("state_unreadable", undefined, false, { state: "HARD_STOP", by, reason: problem });
      return decision(false, "state_unreadable", problem, "pause_capture", "HARD_STOP", h);
    }
    const current = this.state;
    if (current === "HARD_STOP") {
      const h = this.log("glasses_state_change", undefined, false, { state: "HARD_STOP", by, reason: "pause ignored: hard stop is on", previous: "HARD_STOP" });
      return decision(true, "hard_stop", "hard stop is on; capture stays off", "pause_capture", "HARD_STOP", h);
    }
    if (state === "CAPTURE_PAUSED") {
      const h = this.log("glasses_state_change", undefined, false, { state: "CAPTURE_PAUSED", by, reason: reason || "capture already paused", previous: "CAPTURE_PAUSED" });
      return decision(true, "capture_paused", "capture already paused", "pause_capture", "CAPTURE_PAUSED", h);
    }
    try {
      this.states.write("CAPTURE_PAUSED", by, reason);
    } catch (err) {
      return decision(false, "state_write_error", `could not save the pause (${errName(err)})`, "pause_capture", current);
    }
    const h = this.log("glasses_state_change", undefined, false, { state: "CAPTURE_PAUSED", by, reason, previous: state });
    return decision(true, "capture_paused", "capture paused", "pause_capture", "CAPTURE_PAUSED", h);
  }

  private ownerKeyOk(ownerKey: string | null | undefined): boolean {
    const expected = this.stopAuthority.ownerKeySha256;
    if (expected === null) return true;
    const given = createHash("sha256").update(ownerKey ?? "", "utf8").digest("hex");
    const a = Buffer.from(given, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  resumeCapture(by: string, reason = "", ownerKey: string | null = null): GlassesDecision {
    const [state, readable, problem] = this.readState();
    const current = this.state;
    if (!readable) {
      const h = this.log("state_unreadable", undefined, false, { state: "HARD_STOP", by, reason: problem });
      return decision(false, "state_unreadable", problem, "resume_capture", "HARD_STOP", h);
    }
    if (by !== this.stopOwner) {
      const h = this.log("resume_refused", undefined, false, { state: current, by, reason: "only the stop owner can resume capture" });
      return decision(false, "resume_refused", `only the stop owner (${this.stopOwner}) can resume capture`, "resume_capture", current, h);
    }
    if (!this.ownerKeyOk(ownerKey)) {
      const h = this.log("resume_refused", undefined, false, { state: current, by, reason: "owner key did not match" });
      return decision(false, "resume_refused", "owner key did not match", "resume_capture", current, h);
    }
    if (current === "HARD_STOP") {
      return decision(false, "hard_stop", "hard stop is on; the stop owner must lift it first", "resume_capture", "HARD_STOP");
    }
    if (state === "ACTIVE") {
      return decision(true, "active", "capture is not paused", "resume_capture", "ACTIVE");
    }
    const h = this.log("glasses_state_change", undefined, false, { state: "ACTIVE", by, reason, previous: "CAPTURE_PAUSED" });
    if (h === null) {
      return decision(false, "log_error", "audit log could not be written; capture stays paused", "resume_capture", "CAPTURE_PAUSED");
    }
    try {
      this.states.write("ACTIVE", by, reason);
    } catch (err) {
      return decision(false, "state_write_error", `could not save the resume (${errName(err)})`, "resume_capture", "CAPTURE_PAUSED");
    }
    return decision(true, "active", "capture resumed", "resume_capture", "ACTIVE", h);
  }

  hardStop(by: string, reason = ""): GlassesDecision {
    const [state, readable] = this.readState();
    const already = this.killed() || (readable && state === "HARD_STOP");
    if (!already) {
      const before = readable && (state === "ACTIVE" || state === "CAPTURE_PAUSED") ? state : "CAPTURE_PAUSED";
      try {
        this.stopAuthority.kill(by, reason, ["all"]);
      } catch {
        // checked below
      }
      try {
        this.states.write("HARD_STOP", by, reason, before);
      } catch {
        // the kill file is already set, so the stop holds
      }
      const h = this.log("glasses_state_change", undefined, false, { state: "HARD_STOP", by, reason, previous: before });
      if (!this.killed()) {
        return decision(false, "stop_write_error", "could not confirm the stop; treat the glasses as stopped", "hard_stop", "HARD_STOP", h);
      }
      return decision(true, "hard_stop", `hard stop pulled by ${by}`, "hard_stop", "HARD_STOP", h);
    }
    if (!this.killed()) {
      try {
        this.stopAuthority.kill(by, reason || "hard stop", ["all"]);
      } catch {
        // ignore
      }
    }
    if (readable && state !== "HARD_STOP") {
      try {
        this.states.write("HARD_STOP", by, reason, state);
      } catch {
        // ignore
      }
    }
    const h = this.log("hard_stop_repeated", undefined, false, { state: "HARD_STOP", by, reason: reason || "hard stop already on" });
    return decision(true, "hard_stop", "hard stop already on", "hard_stop", "HARD_STOP", h);
  }

  lift(by: string, reason = "", ownerKey: string | null = null): GlassesDecision {
    const rec = this.states.read();
    const [state, readable] = this.readState();
    if (!this.killed() && !(readable && state === "HARD_STOP")) {
      const current = this.state;
      return decision(false, "not_stopped", "no hard stop is on", "lift", current);
    }
    if (by !== this.stopOwner) {
      try {
        this.stopAuthority.lift(by, reason, ownerKey);
      } catch {
        // refusal is logged by stop-authority
      }
      return decision(false, "lift_refused", `only the stop owner (${this.stopOwner}) can lift the stop`, "lift", "HARD_STOP");
    }
    const before = readable ? rec.beforeHardStop : null;
    let target: GlassesState;
    if (!readable || rec.state !== "HARD_STOP") {
      target = "CAPTURE_PAUSED";
    } else if (before === "ACTIVE") {
      target = "ACTIVE";
    } else {
      target = "CAPTURE_PAUSED";
    }
    const h = this.log("glasses_state_change", undefined, false, { state: target, by, reason: reason || "hard stop lifted", previous: "HARD_STOP" });
    if (h === null) {
      return decision(false, "log_error", "audit log could not be written; the hard stop stays on", "lift", "HARD_STOP");
    }
    try {
      this.states.write(target, by, reason);
    } catch (err) {
      return decision(false, "state_write_error", `could not save the lift (${errName(err)})`, "lift", "HARD_STOP");
    }
    try {
      if (this.killed()) {
        const lifted = this.stopAuthority.lift(by, reason, ownerKey);
        if (!lifted) {
          try { this.states.write("HARD_STOP", by, "newer stop arrived during lift", target); } catch { /* ignore */ }
          return decision(false, "lift_superseded", "newer stop arrived during lift; the hard stop stays on", "lift", "HARD_STOP");
        }
      }
    } catch (err) {
      const restore = (why: string) => {
        try { this.states.write("HARD_STOP", by, why, target); } catch { /* ignore */ }
      };
      if (err instanceof Error && err.name === "PermissionError") {
        restore("lift refused");
        return decision(false, "lift_refused", err.message, "lift", "HARD_STOP");
      }
      restore("lift failed");
      return decision(false, "lift_failed", `could not lift (${errName(err)})`, "lift", "HARD_STOP");
    }
    return decision(true, target.toLowerCase(), `hard stop lifted; state ${target}`, "lift", target, h);
  }

  grantConsent(kind: string, by: string, purpose = "", opts: { expiresAt?: number | null; minutes?: number | null } = {}): GlassesDecision {
    let expiresAt = opts.expiresAt ?? null;
    if (opts.minutes !== undefined && opts.minutes !== null) expiresAt = Date.now() / 1000 + Number(opts.minutes) * 60;
    try {
      this.consent.grant(kind, by, purpose, expiresAt);
    } catch (err) {
      return decision(false, "consent_write_error", `could not save consent (${errName(err)})`, kind, this.state);
    }
    const h = this.log("consent_granted", undefined, false, {
      state: this.state, by, reason: purpose, kind,
      expires_at: expiresAt === null ? null : pyFloat(expiresAt),
    });
    return decision(h !== null, h ? "consent_granted" : "log_error",
      h ? `consent granted for ${kind}` : "audit log could not be written", kind, this.state, h);
  }

  withdrawConsent(kind: string, by: string, reason = ""): GlassesDecision {
    try {
      this.consent.withdraw(kind, by);
    } catch (err) {
      this.pauseCapture(by, "consent withdrawal could not be saved");
      return decision(false, "consent_write_error", `could not save the withdrawal (${errName(err)}); capture paused`, kind, this.state);
    }
    const h = this.log("consent_withdrawn", undefined, false, { state: this.state, by, reason, kind });
    return decision(true, "consent_withdrawn", `consent withdrawn for ${kind}`, kind, this.state, h);
  }

  checkCapture(kind: string, payload: unknown = null, session = ""): GlassesDecision {
    const hasPayload = payload !== null && payload !== undefined;
    let allowed: boolean;
    let code: string;
    let reason: string;
    let st: string;
    try {
      const [state, readable, problem] = this.readState();
      if (!readable) {
        [allowed, code, reason, st] = [false, "state_unreadable", problem, "HARD_STOP"];
      } else if (state === "CAPTURE_PAUSED") {
        [allowed, code, reason, st] = [false, "capture_paused", "capture is paused", "CAPTURE_PAUSED"];
      } else if (state === "HARD_STOP" || this.killed()) {
        [allowed, code, reason, st] = [false, "hard_stop", "hard stop is on", "HARD_STOP"];
      } else if (!(CAPTURE_KINDS as readonly string[]).includes(kind)) {
        [allowed, code, reason, st] = [false, "unknown_capture_kind", `'${kind}' is not a known capture kind`, "ACTIVE"];
      } else {
        const [ok, c, r] = this.consent.check(kind);
        if (!ok) [allowed, code, reason, st] = [false, c, r, "ACTIVE"];
        else [allowed, code, reason, st] = [true, "capture_allowed", `${kind} capture allowed`, "ACTIVE"];
      }
    } catch (err) {
      [allowed, code, reason, st] = [false, "state_unreadable", `check failed closed: ${errName(err)}`, "HARD_STOP"];
    }
    const h = this.log("capture_decision", payload, hasPayload, { state: st, kind, allowed, code, reason, session, by: "" });
    if (h === null) {
      return decision(false, "log_error", "audit log could not be written; no record, no capture", kind, st);
    }
    return decision(allowed, code, reason, kind, st, h);
  }

  guardAction(action: string, payload: unknown = null, session = ""): GlassesDecision {
    try {
      return this.guardActionInner(action, payload, session);
    } catch (err) {
      const h = this.log("glasses_action_refused", payload, payload !== null && payload !== undefined, {
        state: "HARD_STOP", action, allowed: false, code: "state_unreadable",
        reason: `gate failed closed: ${errName(err)}`,
      });
      return decision(false, "state_unreadable", "gate failed closed", action, "HARD_STOP", h);
    }
  }

  private refuseLocal(action: string, payload: unknown, session: string, code: string, reason: string, st: string): GlassesDecision {
    const h = this.log("glasses_action_refused", payload, payload !== null && payload !== undefined, { state: st, action, allowed: false, code, reason, session });
    if (h === null) {
      return decision(false, "log_error", "audit log could not be written; no record, no action", action, st);
    }
    return decision(false, code, reason, action, st, h);
  }

  private guardActionInner(action: string, payload: unknown, session: string): GlassesDecision {
    const sa = this.stopAuthority;
    const [state, readable, problem] = this.readState();
    if (!readable) {
      this.log("state_unreadable", undefined, false, { state: "HARD_STOP", by: "", reason: problem });
      return this.refuseLocal(action, payload, session, "state_unreadable", problem, "HARD_STOP");
    }
    if (state === "HARD_STOP" || this.killed()) {
      if (!this.killed()) {
        try {
          sa.kill("glasses-controller", "hard stop recorded in glasses state", ["all"]);
        } catch {
          return this.refuseLocal(action, payload, session, "hard_stop", "hard stop is on", "HARD_STOP");
        }
      }
      const d = sa.guard(action, payload, session);
      if (d.allowed) return this.refuseLocal(action, payload, session, "hard_stop", "hard stop is on", "HARD_STOP");
      return decision(false, d.code, d.reason, action, "HARD_STOP", d.entryHash, d);
    }
    if (state === "CAPTURE_PAUSED" && this.captureActions.has(action)) {
      return this.refuseLocal(action, payload, session, "capture_paused", `'${action}' is a capture action and capture is paused`, "CAPTURE_PAUSED");
    }
    const startState = state as GlassesState;
    const d = sa.guard(action, payload, session);
    if (!d.allowed) return decision(false, d.code, d.reason, action, startState, d.entryHash, d);

    const [endState, endReadable, endProblem] = this.readState();
    if (!endReadable) return this.refuseLocal(action, payload, session, "state_unreadable", endProblem, "HARD_STOP");
    if (this.killed() || endState === "HARD_STOP") {
      return this.refuseLocal(action, payload, session, "hard_stop", "hard stop arrived while the check was pending", "HARD_STOP");
    }
    if (endState !== startState) {
      return this.refuseLocal(action, payload, session, "capture_paused", "capture was paused while the check was pending", endState ?? "HARD_STOP");
    }
    if (endState === "CAPTURE_PAUSED" && this.captureActions.has(action)) {
      return this.refuseLocal(action, payload, session, "capture_paused", `'${action}' is a capture action and capture is paused`, "CAPTURE_PAUSED");
    }
    return decision(true, d.code, d.reason, action, endState ?? startState, d.entryHash, d);
  }

  applyAdapterEvent(adapter: { name?: string; translate(raw: unknown): unknown }, rawEvent: unknown, by = "",
                    ownerKey: string | null = null): GlassesDecision | null {
    const name = adapter.name ?? adapter.constructor.name;
    let event: unknown;
    try {
      event = adapter.translate(rawEvent);
    } catch (err) {
      this.log("adapter_error", undefined, false, { state: this.state, by, adapter: name, reason: `adapter failed: ${errName(err)}; event ignored` });
      return null;
    }
    if (event === null || event === undefined) {
      this.log("adapter_event_ignored", undefined, false, { state: this.state, by, adapter: name, reason: "unknown event" });
      return null;
    }
    const ev = String(event);
    const who = by || "wearer";
    if (ev === "pause_capture") return this.pauseCapture(who);
    if (ev === "hard_stop") return this.hardStop(who);
    if (ev === "resume_capture") return this.resumeCapture(who, "", ownerKey);
    if (ev === "lift") return this.lift(who, "", ownerKey);
    this.log("adapter_event_ignored", undefined, false, { state: this.state, by, adapter: name, reason: "unknown event" });
    return null;
  }
}

export function loadConfig(stateDir: string): Record<string, unknown> {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(stateDir, CONFIG_FILE), "utf8"));
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}
