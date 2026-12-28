/**
 * Consent records for capture kinds.
 *
 * consent.json holds one entry per capture kind: who granted it, the purpose,
 * when, and when it expires. It never holds media, transcripts or names of
 * bystanders. A missing or unreadable consent file means no consent.
 */
import fs from "node:fs";
import { atomicWriteJson } from "./states.js";
import { pyFloat } from "./canonical.js";

export const CAPTURE_KINDS = ["camera", "microphone", "recording", "upload"] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

export class ConsentStore {
  constructor(public readonly path: string) {}

  private load(): [Record<string, unknown> | null, string] {
    if (!fs.existsSync(this.path)) return [{}, ""];
    try {
      const data = JSON.parse(fs.readFileSync(this.path, "utf8"));
      if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("consent file is not an object");
      return [data as Record<string, unknown>, ""];
    } catch (err) {
      const name = err instanceof SyntaxError ? "JSONDecodeError" : (err as Error).constructor.name;
      return [null, `consent file unreadable: ${name}`];
    }
  }

  snapshot(): Record<string, unknown> {
    const [data, problem] = this.load();
    if (data === null) return { unreadable: true, problem };
    return data;
  }

  check(kind: string, now: number = Date.now() / 1000): [boolean, string, string] {
    const [data, problem] = this.load();
    if (data === null) return [false, "no_consent", problem];
    const entry = data[kind];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || (entry as Record<string, unknown>).granted !== true) {
      return [false, "no_consent", `no consent on record for ${kind}`];
    }
    const e = entry as Record<string, unknown>;
    let expires: unknown = e.expires_at;
    if (expires !== undefined && expires !== null) {
      if (typeof expires === "boolean" || (typeof expires !== "number" && typeof expires !== "string")) {
        return [false, "no_consent", `consent expiry for ${kind} is not readable`];
      }
      const num = typeof expires === "string" ? (expires.trim() === "" ? NaN : Number(expires)) : expires;
      if (Number.isNaN(num)) return [false, "no_consent", `consent expiry for ${kind} is not readable`];
      expires = num;
      if (now >= (expires as number)) return [false, "consent_expired", `consent for ${kind} has expired`];
    }
    return [true, "consent_ok", `consent on record for ${kind}`];
  }

  grant(kind: string, by: string, purpose = "", expiresAt: number | null = null): Record<string, unknown> {
    let [data] = this.load();
    if (data === null) data = {};
    const entry = {
      granted: true,
      granted_by: by,
      purpose,
      granted_at: pyFloat(Date.now() / 1000),
      expires_at: expiresAt === null ? null : pyFloat(expiresAt),
    };
    data[kind] = entry;
    atomicWriteJson(this.path, data);
    return entry;
  }

  withdraw(kind: string, by: string): Record<string, unknown> {
    let [data] = this.load();
    if (data === null) data = {};
    const entry = { granted: false, withdrawn_by: by, withdrawn_at: pyFloat(Date.now() / 1000) };
    data[kind] = entry;
    atomicWriteJson(this.path, data);
    return entry;
  }
}
