/**
 * Even Hub (Even Realities G2) adapter wired to the real Even Hub event schema.
 *
 * Reads the event objects an Even Hub app receives through the Even Hub bridge,
 * as defined by `@evenrealities/even_hub_sdk` (checked against 0.0.16) and as
 * emitted by the official Even Hub simulator (`@evenrealities/evenhub-simulator`
 * 0.9.5). Checked against the simulator. Not tested on physical glasses.
 *
 * Event types: 0 CLICK, 1 SCROLL_TOP, 2 SCROLL_BOTTOM, 3 DOUBLE_CLICK,
 * 4 FOREGROUND_ENTER, 5 FOREGROUND_EXIT, 6 ABNORMAL_EXIT, 7 SYSTEM_EXIT,
 * 8 IMU_DATA_REPORT, 9 LONG_PRESS, 10 LONG_PRESS_RELEASE.
 *
 * CLICK is 0, and the protocol buffers encoding drops zero fields, so a single
 * tap can arrive with no eventType. A missing eventType inside a present sys,
 * text or list event counts as CLICK.
 *
 * Default gesture mapping (a proposal, not an Even Realities standard):
 * - long press starts (9) -> pause_capture
 * - double tap (3) -> hard_stop
 * - everything else -> null (ignored and logged)
 *
 * Resume and lift are never mapped to a glasses gesture.
 */
import type { GlassesEvent } from "../states.js";
import { STATE_TEXT } from "./base.js";

export const SDK_PACKAGE = "@evenrealities/even_hub_sdk";
export const SDK_VERSION_CHECKED = "0.0.16";
export const SIMULATOR_PACKAGE = "@evenrealities/evenhub-simulator";
export const SIMULATOR_VERSION_CHECKED = "0.9.5";

export const EVENT_TYPES: Record<number, string> = {
  0: "CLICK", 1: "SCROLL_TOP", 2: "SCROLL_BOTTOM", 3: "DOUBLE_CLICK", 4: "FOREGROUND_ENTER",
  5: "FOREGROUND_EXIT", 6: "ABNORMAL_EXIT", 7: "SYSTEM_EXIT", 8: "IMU_DATA_REPORT",
  9: "LONG_PRESS", 10: "LONG_PRESS_RELEASE",
};

export const EVENT_SOURCES: Record<number, string> = { 0: "none", 1: "glasses_right", 2: "ring", 3: "glasses_left" };

const EVENT_SOURCE_NAMES: Record<string, number> = {
  TOUCHEVENTFORMDUMMYNULL: 0,
  TOUCHEVENTFROMGLASSESR: 1,
  TOUCHEVENTFROMRING: 2,
  TOUCHEVENTFROMGLASSESL: 3,
};

const ENVELOPES: Record<string, string> = {
  SYSEVENT: "sysEvent",
  TEXTEVENT: "textEvent",
  LISTEVENT: "listEvent",
  AUDIOEVENT: "audioEvent",
  MENUITEMCLICKEVENT: "menuItemClickEvent",
};
const INPUT_ENVELOPES = ["sysEvent", "textEvent", "listEvent"];

export const DEFAULT_GESTURE_MAP: Record<string, GlassesEvent> = {
  LONG_PRESS: "pause_capture",
  DOUBLE_CLICK: "hard_stop",
};

function letters(value: string): string {
  return [...value].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join("").toUpperCase();
}

const EVENT_TYPE_NAMES: Record<string, number> = {};
for (const [code, name] of Object.entries(EVENT_TYPES)) {
  EVENT_TYPE_NAMES[letters(name)] = Number(code);
  EVENT_TYPE_NAMES[letters(name) + "EVENT"] = Number(code);
}

function load(raw: unknown): unknown {
  if (raw instanceof Uint8Array) {
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function isDict(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array);
}

function eventType(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "number") {
    if (Number.isInteger(value)) return value in EVENT_TYPES ? value : null;
    return null;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^\d+$/.test(text)) {
      const code = Number(text);
      return code in EVENT_TYPES ? code : null;
    }
    const name = letters(text);
    return name in EVENT_TYPE_NAMES ? EVENT_TYPE_NAMES[name] : null;
  }
  return null;
}

function eventSource(value: unknown): string | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string") {
    const text = value.trim();
    if (/^\d+$/.test(text)) value = Number(text);
    else {
      const mapped = EVENT_SOURCE_NAMES[letters(text)];
      if (mapped === undefined) return null;
      value = mapped;
    }
  }
  if (typeof value === "number" && Number.isInteger(value)) return EVENT_SOURCES[value] ?? null;
  return null;
}

function pick(d: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (key in d) return d[key];
  return undefined;
}

export interface ParsedEvenHubEvent {
  envelope: string;
  event_type: string | null;
  event_source: string | null;
}

export function parseEvent(rawEvent: unknown): ParsedEvenHubEvent | null {
  const data = load(rawEvent);
  let envelope: string | null = null;
  let payload: unknown = null;

  if (Array.isArray(data) && data.length === 2 && typeof data[0] === "string") {
    envelope = ENVELOPES[letters(data[0])] ?? null;
    payload = load(data[1]);
  } else if (isDict(data)) {
    for (const [key, value] of Object.entries(data)) {
      if (ENVELOPES[letters(key)] && isDict(value)) {
        envelope = ENVELOPES[letters(key)];
        payload = value;
        break;
      }
    }
    if (envelope === null && typeof data.type === "string") {
      envelope = ENVELOPES[letters(data.type)] ?? null;
      payload = load(pick(data, "jsonData", "data"));
    }
  }
  if (envelope === null || !isDict(payload)) return null;

  if (envelope === "audioEvent" || envelope === "menuItemClickEvent") {
    return { envelope, event_type: null, event_source: null };
  }
  if (!INPUT_ENVELOPES.includes(envelope)) return null;

  const rawType = pick(payload, "eventType", "Event_Type");
  let code: number | null;
  if (rawType === undefined || rawType === null) code = 0;
  else {
    code = eventType(rawType);
    if (code === null) return { envelope, event_type: null, event_source: null };
  }
  const source = eventSource(pick(payload, "eventSource", "EventSource"));
  return { envelope, event_type: EVENT_TYPES[code], event_source: source };
}

export class EvenHubAdapter {
  readonly name = "even-hub";
  readonly hardwareTested = false;
  readonly simulatorTested = true;
  readonly cutoffRequests: string[][] = [];
  readonly gestureMap: Record<string, GlassesEvent>;

  constructor(gestureMap: Record<string, string> | null = null) {
    const mapping = { ...(gestureMap ?? DEFAULT_GESTURE_MAP) };
    const known = new Set(Object.values(EVENT_TYPES));
    for (const [gesture, target] of Object.entries(mapping)) {
      if (!known.has(gesture)) throw new Error(`unknown Even Hub gesture '${gesture}'`);
      if (target !== "pause_capture" && target !== "hard_stop") {
        throw new Error("an Even Hub gesture may only map to pause_capture or hard_stop");
      }
    }
    this.gestureMap = mapping as Record<string, GlassesEvent>;
  }

  describe(rawEvent: unknown): ParsedEvenHubEvent | null {
    return parseEvent(rawEvent);
  }

  translate(rawEvent: unknown): GlassesEvent | null {
    const parsed = parseEvent(rawEvent);
    if (parsed === null || parsed.event_type === null) return null;
    return this.gestureMap[parsed.event_type] ?? null;
  }

  /** PCM bytes of a microphone audioEvent, or null. Capture data, not a stop gesture. */
  audioFrame(rawEvent: unknown): Uint8Array | null {
    const data = load(rawEvent);
    let payload: unknown = null;
    if (Array.isArray(data) && data.length === 2 && typeof data[0] === "string") {
      if (ENVELOPES[letters(data[0])] === "audioEvent") payload = load(data[1]);
    } else if (isDict(data)) {
      for (const [key, value] of Object.entries(data)) {
        if (ENVELOPES[letters(key)] === "audioEvent") { payload = value; break; }
      }
      if (payload === null && typeof data.type === "string" && ENVELOPES[letters(data.type)] === "audioEvent") {
        payload = load(pick(data, "jsonData", "data"));
      }
    }
    if (!isDict(payload)) return null;
    const pcm = pick(payload, "audioPcm", "pcm");
    if (Array.isArray(pcm) && pcm.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 255)) {
      return Uint8Array.from(pcm as number[]);
    }
    if (typeof pcm === "string") {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(pcm) || pcm.length % 4 !== 0) return null;
      return Uint8Array.from(Buffer.from(pcm, "base64"));
    }
    return null;
  }

  showState(state: string): Record<string, unknown> {
    return { adapter: this.name, state, text: STATE_TEXT[state] ?? "Stopped",
      hardware_tested: this.hardwareTested, simulator_tested: this.simulatorTested };
  }

  stopCapture(kinds: Iterable<string>): Record<string, unknown> {
    const list = [...kinds];
    this.cutoffRequests.push(list);
    return { adapter: this.name, cutoff_requested: list, sent_to_hardware: false,
      note: "records the cutoff request only: not tested on hardware" };
  }
}
