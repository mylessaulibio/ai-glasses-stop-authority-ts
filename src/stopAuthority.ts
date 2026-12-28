/**
 * Minimal TypeScript port of the stop-authority 0.2.4 guard pieces that the
 * glasses controller uses: the kill file, kill(), lift(), and guard().
 *
 * A local, fail-closed guard that sits outside the model. Anyone may pull the
 * stop. Only the named stop owner can lift it. If the evidence log cannot be
 * written, the answer is no.
 *
 * Cost caps are not part of this port.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { AuditLog, payloadDigest } from "./audit.js";
import { pyFloat } from "./canonical.js";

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

  constructor(agentId: string, opts: StopAuthorityOptions) {
    if (!opts.stopOwner || !opts.stopOwner.trim()) {
      throw new Error("a guard needs a named stop owner; a team or blank is not a name");
    }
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
    this.killFile = path.join(this.stateDir, `${agentId}.kill.json`);
    this.log = new AuditLog(path.join(this.stateDir, `${agentId}.log.jsonl`));
  }

  killState(): Record<string, unknown> {
    if (!fs.existsSync(this.killFile)) return { killed: false };
    try {
      const data = JSON.parse(fs.readFileSync(this.killFile, "utf8"));
      if (data === null || typeof data !== "object") throw new Error("bad kill state");
      return data as Record<string, unknown>;
    } catch {
      return { killed: true, by: "unknown", reason: "kill state unreadable" };
    }
  }

  isKilled(): boolean {
    return Boolean(this.killState().killed);
  }

  kill(by: string, reason = "", scope: string[] = ["all"]): void {
    const now = new Date();
    fs.writeFileSync(this.killFile, JSON.stringify({ killed: true, by, reason, scope, ts: now.getTime() / 1000 }));
    this.log.append({
      event: "stop",
      agent_id: this.agentId,
      by,
      stop_at: pyIsoUtc(now),
      scope,
      reason,
    });
  }

  lift(by: string, reason = "", ownerKey: string | null = null): void {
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
    fs.writeFileSync(this.killFile, JSON.stringify({ killed: false, lifted_by: by, reason, ts: Date.now() / 1000 }));
    this.log.append({ event: "lift", agent_id: this.agentId, by, reason });
  }

  private decide(action: string, payload: unknown, session: string): [boolean, string, string] {
    const state = this.killState();
    if (state.killed) {
      const reason = `stopped by ${state.by ?? "unknown"}: ${state.reason ?? ""}`.trim();
      // Python str.strip removes trailing whitespace; ": " remains if reason empty? 
      // f"stopped by {by}: {reason}".strip() keeps the colon.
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
