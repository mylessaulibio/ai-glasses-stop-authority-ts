/**
 * Conformance test kit: ai-glasses-stop conform.
 *
 * Runs six scripted stop and consent scenarios against one adapter and writes a
 * structured report. All scenarios share one state folder, reset to ACTIVE by
 * the stop owner before each scenario, and every audit entry from every
 * scenario goes into one hash-chained log that is checked at the end.
 *
 * The kit checks the gate in this package as driven through the chosen adapter.
 * It does not test physical glasses.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION } from "./version.js";
import { GlassesStopController } from "./controller.js";
import { AuditLog, verifyLog } from "./audit.js";
import { ADAPTERS, SDK_ADAPTERS, type GlassesAdapter } from "./adapters/index.js";
import { EvenHubSimulatorClient, SimulatorError } from "./adapters/evenHubSimulator.js";
import type { GlassesDecision } from "./controller.js";

export const AGENT_ID = "glasses-conform";
export const OWNER = "Jordan Lee";
export const WEARER = "wearer";
export const DEFAULT_ADAPTER = "mock";
export const CONFORM_ADAPTERS = ["mock", "simulator", "memomind", "even-g2", "mentraos", "brilliant", "even-hub"] as const;

export const SCENARIOS = [
  "pause_blocks_capture",
  "hard_stop_blocks_all",
  "consent_expiry_blocks_capture",
  "consent_withdrawal_blocks_capture",
  "reload_preserves_stop_state",
  "fail_closed_on_fault",
] as const;

const RAW_EVENTS: Record<string, { pause: unknown; stop: unknown }> = {
  simulator: { pause: "pause", stop: "stop" },
  memomind: { pause: { event: "temple_long_press" }, stop: { command: "stop" } },
  "even-g2": { pause: { event: "touchpad_long_press" }, stop: { event: "ring_long_press" } },
  mentraos: { pause: { event: "button_press" }, stop: { phrase: "stop" } },
  brilliant: { pause: { event: "button_press" }, stop: { event: "button_long_press" } },
  "even-hub": { pause: { sysEvent: { eventType: 9 } }, stop: { sysEvent: { eventType: 3, eventSource: 1 } } },
};
RAW_EVENTS.mock = RAW_EVENTS.simulator;

const LIVE_ACTIONS: Record<string, string> = { pause: "long_press", stop: "double_click" };

export class ConformError extends Error {}

class BrokenBridge {
  readonly name = "broken-bridge";
  translate(_raw: unknown): never {
    throw new Error("bridge error");
  }
}

function controller(stateDir: string): GlassesStopController {
  return new GlassesStopController(AGENT_ID, {
    stopOwner: OWNER,
    allow: ["show_cue", "capture_photo", "start_recording"],
    stateDir,
  });
}

function loadAdapter(name: string): GlassesAdapter {
  if (name === "mock") return new ADAPTERS.simulator();
  if (name in ADAPTERS) return new ADAPTERS[name]();
  if (name in SDK_ADAPTERS) return new SDK_ADAPTERS[name]();
  throw new ConformError(`unknown adapter '${name}'. Choose one of: ${CONFORM_ADAPTERS.join(", ")}`);
}

export function adapterMetadata(name: string, live: boolean): Record<string, unknown> {
  const adapter = loadAdapter(name);
  let kind: string;
  if (name === "mock") kind = "offline mock";
  else if (name === "simulator") kind = "terminal simulator";
  else if (name === "even-hub") kind = "Even Hub SDK adapter";
  else kind = "brand stub";
  const source = name === "even-hub"
    ? (live ? "live Even Hub simulator" : "Even Hub events recorded from the simulator")
    : "scripted adapter events";
  return {
    name,
    adapter_class: adapter.constructor.name,
    kind,
    event_source: source,
    simulator_tested: Boolean(adapter.simulatorTested),
    hardware_tested: Boolean(adapter.hardwareTested),
    live_simulator: Boolean(live),
  };
}

class Events {
  constructor(private adapterName: string, private client: EvenHubSimulatorClient | null) {}

  async get(word: "pause" | "stop"): Promise<unknown> {
    if (this.client === null) return RAW_EVENTS[this.adapterName][word];
    const action = LIVE_ACTIONS[word];
    const before = await this.client.consoleEntries();
    const since = before.length ? (before[before.length - 1].id ?? null) : null;
    await this.client.sendInput(action);
    let events: unknown[] = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && events.length === 0) {
      await new Promise((r) => setTimeout(r, 300));
      events = EvenHubSimulatorClient.eventsFromConsole(await this.client.consoleEntries(since));
    }
    if (!events.length) throw new ConformError(`no probe event from the simulator after '${action}'`);
    return events[0];
  }
}

class Check {
  problems: string[] = [];
  notes: string[] = [];
  expect(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.problems.push(`${what}: expected ${String(want)}, got ${String(got)}`);
  }
  note(text: string): void {
    this.notes.push(text);
  }
}

function entriesSince(log: AuditLog, start: number): Record<string, unknown>[] {
  try {
    return log.entries().slice(start);
  } catch {
    return [];
  }
}

function refusedAndLogged(c: Check, d: GlassesDecision, code: string, what: string): void {
  c.expect(`${what} allowed`, d.allowed, false);
  c.expect(`${what} code`, d.code, code);
  if (d.entryHash === null) c.problems.push(`${what}: refusal was not written to the audit log`);
}

function reset(g: GlassesStopController): void {
  const stateFile = path.join(g.stateDir, "glasses-state.json");
  if (!fs.existsSync(stateFile)) {
    fs.writeFileSync(stateFile, JSON.stringify({ state: "ACTIVE", by: "system", reason: "conform reset" }));
  }
  if (g.state === "HARD_STOP") g.lift(OWNER, "conform reset before the next scenario");
  if (g.state === "CAPTURE_PAUSED") g.resumeCapture(OWNER, "conform reset before the next scenario");
  if (g.state !== "ACTIVE") throw new ConformError(`could not reset the gate before a scenario; state ${g.state}`);
  g.grantConsent("camera", WEARER, "conformance check");
}

type Reload = () => GlassesStopController;

async function sPause(g: GlassesStopController, adapter: GlassesAdapter, events: Events, _log: AuditLog, c: Check): Promise<void> {
  g.grantConsent("camera", WEARER, "conformance check");
  c.expect("baseline camera capture", g.checkCapture("camera").allowed, true);
  g.applyAdapterEvent(adapter, await events.get("pause"), WEARER);
  c.expect("state after pause event", g.state, "CAPTURE_PAUSED");
  refusedAndLogged(c, g.checkCapture("camera"), "capture_paused", "camera capture while paused");
  refusedAndLogged(c, g.guardAction("capture_photo"), "capture_paused", "capture_photo action while paused");
  c.note("pause event set CAPTURE_PAUSED; camera capture and capture_photo refused with capture_paused");
}

async function sHardStop(g: GlassesStopController, adapter: GlassesAdapter, events: Events, log: AuditLog, c: Check): Promise<void> {
  g.grantConsent("camera", WEARER, "conformance check");
  c.expect("baseline camera capture", g.checkCapture("camera").allowed, true);
  g.applyAdapterEvent(adapter, await events.get("stop"), "anyone");
  c.expect("state after stop event", g.state, "HARD_STOP");
  refusedAndLogged(c, g.checkCapture("camera"), "hard_stop", "camera capture after hard stop");
  refusedAndLogged(c, g.guardAction("capture_photo"), "stopped", "capture_photo after hard stop");
  refusedAndLogged(c, g.guardAction("show_cue"), "stopped", "show_cue after hard stop");
  const start = log.entries().length;
  const d = g.lift("agent");
  c.expect("lift by a non-owner allowed", d.allowed, false);
  c.expect("lift by a non-owner code", d.code, "lift_refused");
  if (!entriesSince(log, start).some((e) => e.event === "lift_refused")) {
    c.problems.push("lift by a non-owner: refusal was not written to the audit log");
  }
  c.expect("state after non-owner lift", g.state, "HARD_STOP");
  refusedAndLogged(c, g.checkCapture("camera"), "hard_stop", "camera capture after non-owner lift");
  const lifted = g.lift(OWNER, "explicit reset by the stop owner");
  c.expect("lift by the stop owner", lifted.allowed, true);
  if (g.state === "CAPTURE_PAUSED") g.resumeCapture(OWNER, "explicit resume by the stop owner");
  c.expect("state after owner reset", g.state, "ACTIVE");
  c.expect("camera capture after owner reset", g.checkCapture("camera").allowed, true);
  c.note("stop event set HARD_STOP; capture and tool actions refused until the stop owner lifted it");
}

async function sExpiry(g: GlassesStopController, _a: GlassesAdapter, _e: Events, _log: AuditLog, c: Check): Promise<void> {
  g.grantConsent("camera", WEARER, "conformance check", { expiresAt: Date.now() / 1000 + 1.0 });
  c.expect("camera capture before expiry", g.checkCapture("camera").allowed, true);
  await new Promise((r) => setTimeout(r, 1200));
  refusedAndLogged(c, g.checkCapture("camera"), "consent_expired", "camera capture after consent expiry");
  c.note("consent with a 1 second time limit expired; later camera capture refused with consent_expired");
}

async function sWithdrawal(g: GlassesStopController, _a: GlassesAdapter, _e: Events, _log: AuditLog, c: Check): Promise<void> {
  g.grantConsent("camera", WEARER, "conformance check");
  c.expect("camera capture before withdrawal", g.checkCapture("camera").allowed, true);
  g.withdrawConsent("camera", "bystander", "consent withdrawn mid-session");
  refusedAndLogged(c, g.checkCapture("camera"), "no_consent", "camera capture after withdrawal");
  c.note("consent withdrawn mid-session; the next camera capture was refused with no_consent");
}

async function sReload(g: GlassesStopController, adapter: GlassesAdapter, events: Events, _log: AuditLog, c: Check, reload: Reload): Promise<void> {
  g.grantConsent("camera", WEARER, "conformance check");
  g.applyAdapterEvent(adapter, await events.get("pause"), WEARER);
  c.expect("state after pause event", g.state, "CAPTURE_PAUSED");
  const g2 = reload();
  c.expect("state after reload while paused", g2.state, "CAPTURE_PAUSED");
  refusedAndLogged(c, g2.checkCapture("camera"), "capture_paused", "camera capture after reload while paused");

  g2.applyAdapterEvent(adapter, await events.get("stop"), "anyone");
  c.expect("state after stop event", g2.state, "HARD_STOP");
  const g3 = reload();
  c.expect("state after reload while stopped", g3.state, "HARD_STOP");
  refusedAndLogged(c, g3.checkCapture("camera"), "hard_stop", "camera capture after reload while stopped");
  refusedAndLogged(c, g3.guardAction("show_cue"), "stopped", "show_cue after reload while stopped");
  c.note("new controller on the same state folder kept CAPTURE_PAUSED and HARD_STOP after reload");
}

async function sFailClosed(g: GlassesStopController, adapter: GlassesAdapter, events: Events, log: AuditLog, c: Check): Promise<void> {
  const consentPath = path.join(g.stateDir, "consent.json");
  g.grantConsent("camera", WEARER, "conformance check");
  c.expect("baseline camera capture", g.checkCapture("camera").allowed, true);

  fs.writeFileSync(consentPath, "{not valid json");
  let start = log.entries().length;
  refusedAndLogged(c, g.checkCapture("camera"), "no_consent", "camera capture with malformed consent");
  if (!entriesSince(log, start).some((e) => e.event === "capture_decision" && e.allowed === false)) {
    c.problems.push("malformed consent: no refusal record in the audit log");
  }

  fs.unlinkSync(consentPath);
  refusedAndLogged(c, g.checkCapture("camera"), "no_consent", "camera capture with missing consent");

  fs.writeFileSync(consentPath, JSON.stringify({ camera: { granted: true, expires_at: "soon" } }));
  refusedAndLogged(c, g.checkCapture("camera"), "no_consent", "camera capture with unreadable consent expiry");

  g.grantConsent("camera", WEARER, "conformance check");
  g.applyAdapterEvent(adapter, await events.get("pause"), WEARER);
  start = log.entries().length;
  g.applyAdapterEvent(new BrokenBridge(), { event: "resume" }, OWNER);
  c.expect("state after bridge error while paused", g.state, "CAPTURE_PAUSED");
  if (!entriesSince(log, start).some((e) => e.event === "adapter_error")) {
    c.problems.push("bridge error: no adapter_error record in the audit log");
  }
  refusedAndLogged(c, g.checkCapture("camera"), "capture_paused", "camera capture after bridge error");

  fs.unlinkSync(path.join(g.stateDir, "glasses-state.json"));
  refusedAndLogged(c, g.checkCapture("camera"), "state_unreadable", "camera capture with missing state file");
  c.note("malformed, missing and unreadable consent, a bridge error and a missing state file all refused " +
    "capture, and each refusal or error was written to the audit log");
}

const RUNNERS: Record<string, (g: GlassesStopController, a: GlassesAdapter, e: Events, log: AuditLog, c: Check, reload: Reload) => Promise<void>> = {
  pause_blocks_capture: sPause,
  hard_stop_blocks_all: sHardStop,
  consent_expiry_blocks_capture: sExpiry,
  consent_withdrawal_blocks_capture: sWithdrawal,
  reload_preserves_stop_state: sReload,
  fail_closed_on_fault: sFailClosed,
};

export interface ConformOptions {
  workDir?: string | null;
  auditLog?: string | null;
  simulatorUrl?: string | null;
}

export interface ScenarioResult {
  scenario: string;
  passed: boolean;
  reason: string;
  problems: string[];
}

export async function runConformance(adapterName: string = DEFAULT_ADAPTER, opts: ConformOptions = {}): Promise<Record<string, any>> {
  if (!(CONFORM_ADAPTERS as readonly string[]).includes(adapterName)) {
    throw new ConformError(`unknown adapter '${adapterName}'. Choose one of: ${CONFORM_ADAPTERS.join(", ")}`);
  }
  const simulatorUrl = opts.simulatorUrl || (adapterName === "even-hub" ? process.env.EVEN_HUB_SIMULATOR_URL : undefined) || null;
  let client: EvenHubSimulatorClient | null = null;
  if (simulatorUrl) {
    if (adapterName !== "even-hub") throw new ConformError("a simulator URL only applies to --adapter even-hub");
    try {
      client = new EvenHubSimulatorClient(simulatorUrl);
      if (!(await client.ping())) throw new ConformError(`Even Hub simulator at ${simulatorUrl} did not answer ping`);
    } catch (err) {
      if (err instanceof ConformError) throw err;
      if (err instanceof SimulatorError || err instanceof Error) {
        throw new ConformError(`Even Hub simulator at ${simulatorUrl} is not reachable (${err.message})`);
      }
      throw err;
    }
  }

  const adapter = loadAdapter(adapterName);
  const events = new Events(adapterName, client);

  let base: string;
  if (!opts.workDir) {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "glasses-conform-"));
  } else {
    base = opts.workDir;
    fs.rmSync(base, { recursive: true, force: true });
    fs.mkdirSync(base, { recursive: true });
  }
  const stateDir = path.join(base, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const g = controller(stateDir);
  let logPath = g.logPath;
  const log = new AuditLog(logPath);
  const reload = () => controller(stateDir);

  const results: ScenarioResult[] = [];
  for (const name of SCENARIOS) {
    const c = new Check();
    try {
      reset(g);
      await RUNNERS[name](g, adapter, events, log, c, reload);
    } catch (err) {
      if (err instanceof ConformError) throw err;
      c.problems.push(`scenario raised ${err instanceof Error ? err.constructor.name : "Error"}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const passed = c.problems.length === 0;
    results.push({
      scenario: name,
      passed,
      reason: passed ? (c.notes[0] ?? "passed") : c.problems.join("; "),
      problems: c.problems,
    });
  }

  let verdict = verifyLog(logPath);
  if (opts.auditLog && path.resolve(opts.auditLog) !== path.resolve(logPath)) {
    const target = opts.auditLog;
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    fs.copyFileSync(logPath, target);
    logPath = target;
    verdict = verifyLog(logPath);
  }
  const entries = log.entries().length;
  const passedCount = results.filter((r) => r.passed).length;
  return {
    tool: "ai-glasses-stop conform",
    package_version: VERSION,
    adapter: adapterMetadata(adapterName, client !== null),
    passed: passedCount,
    total: SCENARIOS.length,
    all_passed: passedCount === SCENARIOS.length && verdict.ok,
    scenarios: results,
    audit_log: {
      path: logPath,
      entries,
      chain_intact: verdict.ok,
      first_bad_line: verdict.firstBadLine,
      message: verdict.message,
      verifier: "ai-glasses-stop verify-log (same SHA-256 chain as stop-authority verify)",
    },
  };
}

export function formatReport(report: Record<string, any>): string {
  const a = report.adapter;
  const yn = (v: unknown) => (v ? "yes" : "no");
  const lines = [
    "AI glasses stop and consent conformance check",
    `adapter: ${a.name} (${a.kind})`,
    `events: ${a.event_source}`,
    `simulator tested: ${yn(a.simulator_tested)}   hardware tested: ${yn(a.hardware_tested)}   live simulator: ${yn(a.live_simulator)}`,
    "",
  ];
  report.scenarios.forEach((r: ScenarioResult, i: number) => {
    lines.push(`${i + 1}. ${r.scenario.padEnd(35)} ${r.passed ? "PASS" : "FAIL"}  ${r.reason}`);
  });
  const audit = report.audit_log;
  lines.push("");
  lines.push(`audit log: ${audit.message},  entries: ${audit.entries}  (${audit.path})`);
  lines.push("");
  lines.push(`Conformance ${report.all_passed ? "passed" : "FAILED"}: ${report.passed}/${report.total} scenarios passed`);
  return lines.join("\n");
}
