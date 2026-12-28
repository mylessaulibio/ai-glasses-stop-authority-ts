/**
 * Common adapter interface for glasses brands.
 *
 * An adapter turns a brand's raw input event into one glasses event:
 * pause_capture, resume_capture, hard_stop or lift. Unknown events return null
 * and are never guessed.
 */
import type { GlassesEvent } from "../states.js";

export interface GlassesAdapter {
  readonly name: string;
  readonly hardwareTested: boolean;
  readonly simulatorTested?: boolean;
  translate(rawEvent: unknown): GlassesEvent | null;
  showState(state: string): Record<string, unknown>;
  stopCapture(kinds: Iterable<string>): Record<string, unknown>;
}

export const STATE_TEXT: Record<string, string> = {
  ACTIVE: "Capture on",
  CAPTURE_PAUSED: "Capture paused",
  HARD_STOP: "Stopped",
};

/** Base for brand stubs. Not tested on hardware. */
export class StubAdapter implements GlassesAdapter {
  readonly name: string = "stub";
  readonly hardwareTested: boolean = false;
  readonly eventMap: Record<string, GlassesEvent> = {};
  readonly cutoffRequests: string[][] = [];

  static key(rawEvent: unknown): string | null {
    if (typeof rawEvent === "string") return "event\u0000" + rawEvent;
    if (rawEvent !== null && typeof rawEvent === "object" && !Array.isArray(rawEvent)) {
      const obj = rawEvent as Record<string, unknown>;
      for (const field of ["event", "type", "command", "phrase"]) {
        const value = obj[field];
        if (typeof value === "string") return field + "\u0000" + value.trim().toLowerCase();
      }
    }
    return null;
  }

  translate(rawEvent: unknown): GlassesEvent | null {
    const key = StubAdapter.key(rawEvent);
    if (key === null) return null;
    return this.eventMap[key] ?? null;
  }

  showState(state: string): Record<string, unknown> {
    return { adapter: this.name, state, text: STATE_TEXT[state] ?? "Stopped", hardware_tested: this.hardwareTested };
  }

  stopCapture(kinds: Iterable<string>): Record<string, unknown> {
    const list = [...kinds];
    this.cutoffRequests.push(list);
    return { adapter: this.name, cutoff_requested: list, sent_to_hardware: false, note: "stub only: not tested on hardware" };
  }
}

export function mapKey(field: string, value: string): string {
  return field + "\u0000" + value;
}
