/** Scripted demo. No glasses needed. */
import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "./adapters/index.js";
import { GlassesStopController, type GlassesDecision } from "./controller.js";
import { verifyLog } from "./audit.js";

export const AGENT_ID = "glasses-assistant";
export const OWNER = "Jordan Lee";
export const DEFAULT_DEMO_DIR = ".glasses_stop_demo";
export const BRAKE_DRILL = "https://killswitch.aihabits.ai/";

const BRAND_EVENTS: Record<string, Record<string, unknown>> = {
  simulator: { pause: "pause", resume: "resume", stop: "stop", lift: "lift" },
  memomind: { pause: { event: "temple_long_press" }, resume: { event: "temple_tap" }, stop: { command: "stop" }, lift: { command: "lift" } },
  "even-g2": { pause: { event: "touchpad_long_press" }, resume: { event: "touchpad_double_tap" }, stop: { event: "ring_long_press" }, lift: { event: "ring_double_press" } },
  mentraos: { pause: { event: "button_press" }, resume: { event: "button_double_press" }, stop: { phrase: "stop" }, lift: { command: "lift" } },
  brilliant: { pause: { event: "button_press" }, resume: { event: "button_double_press" }, stop: { event: "button_long_press" }, lift: { event: "tap_triple" } },
};

function freshDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function verdict(d: GlassesDecision): string {
  return `${d.allowed ? "ALLOWED" : "REFUSED"}  ${d.code}`;
}

export function runDemo(adapterName = "simulator", stateDir: string | null = null, out: (line: string) => void = console.log): number {
  const failures: string[] = [];
  const expect = (what: string, got: unknown, want: unknown) => {
    if (got !== want) failures.push(`${what}: expected ${String(want)}, got ${String(got)}`);
  };
  const line = (n: number, label: string, value: string) => out(`${String(n).padStart(2)}. ${label.padEnd(28)} ${value}`);

  const adapter = getAdapter(adapterName);
  const events = BRAND_EVENTS[adapterName];
  const folder = stateDir ?? DEFAULT_DEMO_DIR;
  freshDir(folder);
  const g = new GlassesStopController(AGENT_ID, { stopOwner: OWNER, allow: ["show_cue", "capture_photo"], stateDir: folder });
  const send = (word: string, by: string) => g.applyAdapterEvent(adapter, events[word], by);

  out("AI glasses stop-authority demo (no glasses needed)");
  if (adapterName !== "simulator") out(`Adapter: ${adapter.name} (stub, not tested on hardware)`);
  out("");

  line(1, "start", `state ${g.state}`);
  expect("start state", g.state, "ACTIVE");

  g.grantConsent("camera", "wearer", "meeting notes");
  line(2, "consent granted for camera", "by wearer");

  let d = g.checkCapture("camera");
  line(3, "capture photo", verdict(d));
  expect("capture before pause", `${d.allowed}|${d.code}`, "true|capture_allowed");

  d = g.guardAction("show_cue");
  line(4, "agent shows cue card", verdict(d));
  expect("cue before pause", `${d.allowed}|${d.code}`, "true|allowed");

  send("pause", "wearer");
  line(5, "wearer pauses capture", `state ${g.state}`);
  expect("state after pause", g.state, "CAPTURE_PAUSED");
  expect("pause leaves stop-authority running", g.stopAuthority.isKilled(), false);

  d = g.checkCapture("camera");
  line(6, "capture photo", verdict(d));
  expect("capture while paused", `${d.allowed}|${d.code}`, "false|capture_paused");

  d = g.guardAction("show_cue");
  line(7, "agent shows cue card", verdict(d));
  expect("cue while paused", `${d.allowed}|${d.code}`, "true|allowed");

  send("stop", "anyone");
  line(8, "anyone pulls hard stop", `state ${g.state}`);
  expect("state after stop", g.state, "HARD_STOP");
  expect("stop-authority killed", g.stopAuthority.isKilled(), true);

  d = g.guardAction("show_cue");
  line(9, "agent shows cue card", verdict(d));
  expect("cue after stop", `${d.allowed}|${d.code}`, "false|stopped");

  d = g.checkCapture("camera");
  line(10, "capture photo", verdict(d));
  expect("capture after stop", `${d.allowed}|${d.code}`, "false|hard_stop");

  d = g.lift("agent", "let me back in");
  const text = d.code === "lift_refused" ? "only the stop owner can lift" : d.reason;
  line(11, "agent tries to lift stop", `${d.allowed ? "ALLOWED" : "REFUSED"}  ${text}`);
  expect("agent lift", `${d.allowed}|${d.code}|${g.state}`, "false|lift_refused|HARD_STOP");

  send("lift", OWNER);
  const st = g.state;
  const note = st === "CAPTURE_PAUSED" ? " (capture stays paused)" : "";
  line(12, "stop owner lifts stop", `state ${st}${note}`);
  expect("state after lift", st, "CAPTURE_PAUSED");

  const v = verifyLog(g.logPath);
  const entries = g.audit.entries().length;
  line(13, "audit log", `${v.message},  entries: ${entries}`);
  expect("audit chain", v.ok, true);
  out("");

  if (failures.length) {
    out("Demo failed:");
    for (const f of failures) out("  " + f);
    return 1;
  }
  out(`Demo passed. Next: ai-glasses-stop verify-log ${path.join(folder, AGENT_ID + ".log.jsonl")}`);
  out(`Brake Drill self-check: ${BRAKE_DRILL}`);
  return 0;
}
