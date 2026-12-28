import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { GlassesStopController } from "../src/controller.js";
import { AuditLog, verifyLog } from "../src/audit.js";
import { canonical, parsePreservingNumbers, pyFloat } from "../src/canonical.js";
import { EvenHubAdapter, parseEvent } from "../src/adapters/evenHub.js";
import { EvenG2Adapter, MemoMindAdapter, MentraOSAdapter, BrilliantLabsAdapter, SimulatorAdapter } from "../src/adapters/stubs.js";
import { runConformance, CONFORM_ADAPTERS, SCENARIOS } from "../src/conformance.js";
import { runDemo } from "../src/demo.js";
import { run as runInspection } from "../examples/field-inspection-checklist.js";

const OWNER = "Jordan Lee";
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.js");

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "glasses-ts-test-"));
}

function make(name = "glasses-assistant", extra: Record<string, unknown> = {}): GlassesStopController {
  return new GlassesStopController(name, { stopOwner: OWNER, allow: ["show_cue", "capture_photo"], stateDir: tmp(), ...extra });
}

function events(g: GlassesStopController): string[] {
  return g.audit.entries().map((e) => String(e.event));
}

function pythonVerify(logPath: string): { available: boolean; ok: boolean; out: string } {
  const candidates = [process.env.STOP_AUTHORITY_BIN, "stop-authority", "/tmp/ai-glasses-stop-venv/bin/stop-authority"].filter(Boolean) as string[];
  for (const bin of candidates) {
    const r = spawnSync(bin, ["verify-log", logPath], { encoding: "utf8" });
    if (r.error) continue;
    return { available: true, ok: r.status === 0, out: (r.stdout || "").trim() };
  }
  return { available: false, ok: false, out: "" };
}

test("fresh start is ACTIVE and logged", () => {
  const g = make();
  assert.equal(g.state, "ACTIVE");
  assert.equal(g.audit.entries()[0].event, "glasses_state_change");
  assert.equal(g.audit.entries()[0].state, "ACTIVE");
});

test("pause, owner resume, and non-owner resume refused", () => {
  const g = make();
  assert.equal(g.pauseCapture("wearer").allowed, true);
  assert.equal(g.state, "CAPTURE_PAUSED");
  const refused = g.resumeCapture("agent");
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, "resume_refused");
  assert.equal(g.state, "CAPTURE_PAUSED");
  assert.ok(events(g).includes("resume_refused"));
  assert.equal(g.resumeCapture(OWNER).allowed, true);
  assert.equal(g.state, "ACTIVE");
});

test("hard stop and owner lift restore the state before the stop", () => {
  const a = make("a");
  a.hardStop("anyone");
  assert.equal(a.state, "HARD_STOP");
  assert.equal(a.stopAuthority.isKilled(), true);
  assert.equal(a.lift(OWNER).allowed, true);
  assert.equal(a.state, "ACTIVE");

  const b = make("b");
  b.pauseCapture("wearer");
  b.hardStop("anyone");
  b.lift(OWNER);
  assert.equal(b.state, "CAPTURE_PAUSED");
});

test("lift by anyone else is refused and logged", () => {
  const g = make();
  g.hardStop("anyone");
  const d = g.lift("agent");
  assert.equal(d.allowed, false);
  assert.equal(d.code, "lift_refused");
  assert.equal(g.state, "HARD_STOP");
  assert.ok(events(g).includes("lift_refused"));
});

test("repeated hard stop stays stopped", () => {
  const g = make();
  g.hardStop("anyone");
  g.hardStop("someone else");
  assert.equal(g.state, "HARD_STOP");
  assert.ok(events(g).includes("hard_stop_repeated"));
});

test("reload preserves pause and hard stop", () => {
  const dir = tmp();
  const a = new GlassesStopController("a", { stopOwner: OWNER, stateDir: dir });
  a.pauseCapture("wearer");
  const b = new GlassesStopController("a", { stopOwner: OWNER, stateDir: dir });
  assert.equal(b.state, "CAPTURE_PAUSED");
  b.hardStop("anyone");
  const c = new GlassesStopController("a", { stopOwner: OWNER, stateDir: dir });
  assert.equal(c.state, "HARD_STOP");
});

test("consent expiry and withdrawal block capture", async () => {
  const g = make();
  g.grantConsent("camera", "wearer", "test", { expiresAt: Date.now() / 1000 + 0.3 });
  assert.equal(g.checkCapture("camera").allowed, true);
  await new Promise((r) => setTimeout(r, 450));
  const expired = g.checkCapture("camera");
  assert.equal(expired.allowed, false);
  assert.equal(expired.code, "consent_expired");
  g.grantConsent("camera", "wearer");
  g.withdrawConsent("camera", "bystander");
  const withdrawn = g.checkCapture("camera");
  assert.equal(withdrawn.allowed, false);
  assert.equal(withdrawn.code, "no_consent");
});

test("pause blocks capture actions but not cue cards", () => {
  const g = make();
  g.pauseCapture("wearer");
  const photo = g.guardAction("capture_photo");
  assert.equal(photo.allowed, false);
  assert.equal(photo.code, "capture_paused");
  const cue = g.guardAction("show_cue");
  assert.equal(cue.allowed, true);
  assert.equal(g.stopAuthority.isKilled(), false);
});

test("hard stop refuses every action as stopped", () => {
  const g = make();
  g.hardStop("anyone");
  for (const action of ["show_cue", "capture_photo"]) {
    const d = g.guardAction(action);
    assert.equal(d.allowed, false);
    assert.equal(d.code, "stopped");
  }
});

test("action not on the allowlist is refused", () => {
  const d = make().guardAction("upload_photo");
  assert.equal(d.allowed, false);
  assert.equal(d.code, "not_allowed");
});

test("approval denied is refused, and a pause during approval wins", () => {
  const denied = make("d", { requireApproval: ["save_note"], approver: () => false });
  assert.equal(denied.guardAction("save_note").code, "approval_denied");

  const holder: { g?: GlassesStopController } = {};
  const pausing = make("p", { requireApproval: ["save_note"], approver: () => { holder.g!.pauseCapture("wearer"); return true; } });
  holder.g = pausing;
  const d = pausing.guardAction("save_note");
  assert.equal(d.allowed, false);
  assert.equal(d.code, "capture_paused");
});

test("unreadable or missing state file is HARD_STOP", () => {
  const a = make("a");
  fs.writeFileSync(path.join(a.stateDir, "glasses-state.json"), "{not json");
  assert.equal(a.state, "HARD_STOP");
  assert.equal(a.guardAction("show_cue").code, "state_unreadable");
  const b = make("b");
  fs.unlinkSync(path.join(b.stateDir, "glasses-state.json"));
  assert.equal(b.state, "HARD_STOP");
});

test("unreadable kill file is HARD_STOP", () => {
  const g = make();
  g.grantConsent("camera", OWNER);
  fs.writeFileSync(g.stopAuthority.killFile, "{not json");
  assert.equal(g.state, "HARD_STOP");
  assert.equal(g.checkCapture("camera").code, "hard_stop");
});

test("adapter error is ignored and logged", () => {
  const g = make();
  g.pauseCapture("wearer");
  const broken = { name: "broken", translate() { throw new Error("crash"); } };
  assert.equal(g.applyAdapterEvent(broken, "resume", OWNER), null);
  assert.equal(g.state, "CAPTURE_PAUSED");
  assert.ok(events(g).includes("adapter_error"));
});

test("payload is stored only as a hash", () => {
  const g = make();
  const secret = "PAYLOAD-TEXT-THAT-MUST-NOT-BE-STORED";
  g.grantConsent("camera", OWNER);
  g.checkCapture("camera", { transcript: secret });
  g.guardAction("show_cue", { transcript: secret });
  assert.ok(!fs.readFileSync(g.logPath, "utf8").includes(secret));
});

test("edit, delete or reorder breaks the chain", () => {
  for (const change of ["edit", "delete", "reorder"]) {
    const g = make(change);
    g.grantConsent("camera", OWNER);
    g.checkCapture("camera");
    g.pauseCapture("wearer");
    g.hardStop("anyone");
    const lines = fs.readFileSync(g.logPath, "utf8").split("\n").filter((l) => l.trim());
    if (change === "edit") {
      const e = JSON.parse(lines[2]);
      e.reason = "changed after the fact";
      lines[2] = JSON.stringify(e);
    } else if (change === "delete") lines.splice(2, 1);
    else [lines[2], lines[3]] = [lines[3], lines[2]];
    fs.writeFileSync(g.logPath, lines.join("\n") + "\n");
    const v = verifyLog(g.logPath);
    assert.equal(v.ok, false, change);
    const py = pythonVerify(g.logPath);
    if (py.available) assert.equal(py.ok, false, "python " + change);
  }
});

test("canonical JSON matches Python json.dumps", () => {
  assert.equal(canonical({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonical(pyFloat(1)), "1.0");
  assert.equal(canonical(pyFloat(0.00001)), "1e-05");
  assert.equal(canonical(pyFloat(1e16)), "1e+16");
  assert.equal(canonical("caf\u00e9"), '"caf\\u00e9"');
  const parsed = parsePreservingNumbers('{"ts": 1.0, "n": 1}') as Record<string, unknown>;
  assert.equal(canonical(parsed), '{"n":1,"ts":1.0}');
});

test("brand stubs map their events and are not hardware tested", () => {
  assert.equal(new SimulatorAdapter().translate("pause"), "pause_capture");
  assert.equal(new MemoMindAdapter().translate({ event: "temple_long_press" }), "pause_capture");
  assert.equal(new EvenG2Adapter().translate({ event: "ring_long_press" }), "hard_stop");
  assert.equal(new MentraOSAdapter().translate({ phrase: "stop" }), "hard_stop");
  assert.equal(new BrilliantLabsAdapter().translate({ event: "button_long_press" }), "hard_stop");
  for (const a of [new MemoMindAdapter(), new EvenG2Adapter(), new MentraOSAdapter(), new BrilliantLabsAdapter()]) {
    assert.equal(a.hardwareTested, false);
  }
});

test("Even Hub events: long press pauses, double tap stops, tap is ignored", () => {
  const a = new EvenHubAdapter();
  assert.equal(a.simulatorTested, true);
  assert.equal(a.hardwareTested, false);
  assert.equal(a.translate({ sysEvent: { eventType: 9 } }), "pause_capture");
  assert.equal(a.translate({ sysEvent: { eventType: 3, eventSource: 1 } }), "hard_stop");
  assert.equal(a.translate({ sysEvent: { eventSource: 1 } }), null);
  assert.equal(a.translate({ textEvent: { containerID: 1, eventType: 1 } }), null);
  assert.equal(a.translate(["sys_event", { eventType: 9 }]), "pause_capture");
  assert.equal(a.translate(JSON.stringify({ type: "sysEvent", jsonData: { eventType: 3 } })), "hard_stop");
  assert.equal(parseEvent({ audioEvent: {} })?.event_type, null);
  assert.throws(() => new EvenHubAdapter({ CLICK: "lift" }));
});

test("conform passes 6/6 on every offline adapter and Python verifies the log", async () => {
  for (const adapter of CONFORM_ADAPTERS) {
    const dir = tmp();
    const report = await runConformance(adapter, { workDir: dir });
    assert.equal(report.passed, SCENARIOS.length, adapter + " " + JSON.stringify(report.scenarios));
    assert.equal(report.all_passed, true, adapter);
    assert.equal(report.audit_log.chain_intact, true);
    const py = pythonVerify(report.audit_log.path);
    if (py.available) {
      assert.equal(py.ok, true, adapter + " python: " + py.out);
      assert.equal(py.out, "chain intact");
    }
  }
});

test("conform rejects an unknown adapter and a simulator URL on the wrong adapter", async () => {
  await assert.rejects(() => runConformance("nope"), /unknown adapter/);
  await assert.rejects(() => runConformance("mock", { simulatorUrl: "http://127.0.0.1:9898" }), /only applies/);
});

test("live Even Hub simulator conform, when EVEN_HUB_SIMULATOR_URL is set", async (t) => {
  const url = process.env.EVEN_HUB_SIMULATOR_URL;
  if (!url) {
    t.skip("EVEN_HUB_SIMULATOR_URL not set");
    return;
  }
  const report = await runConformance("even-hub", { workDir: tmp(), simulatorUrl: url });
  assert.equal(report.all_passed, true, JSON.stringify(report.scenarios));
  assert.equal(report.adapter.live_simulator, true);
  const py = pythonVerify(report.audit_log.path);
  if (py.available) assert.equal(py.ok, true);
});

test("demo passes and its log verifies", () => {
  const dir = tmp();
  const lines: string[] = [];
  assert.equal(runDemo("simulator", dir, (l) => lines.push(l)), 0);
  assert.ok(lines.some((l) => l.startsWith("Demo passed.")));
  const log = path.join(dir, "glasses-assistant.log.jsonl");
  assert.equal(verifyLog(log).ok, true);
  const py = pythonVerify(log);
  if (py.available) assert.equal(py.ok, true);
});

test("field inspection example passes", () => {
  const lines: string[] = [];
  assert.equal(runInspection(tmp(), (l) => lines.push(l)), 0);
  assert.ok(lines.some((l) => l.startsWith("Inspection example passed.")));
});

test("CLI conform exits 0 and verify-log reports chain intact", () => {
  const dir = tmp();
  const r = spawnSync(process.execPath, [cli, "conform", "--work-dir", dir, "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.passed, 6);
  const v = spawnSync(process.execPath, [cli, "verify-log", report.audit_log.path], { encoding: "utf8" });
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), "chain intact");
});

test("AuditLog append keeps the chain across instances", () => {
  const dir = tmp();
  const p = path.join(dir, "x.log.jsonl");
  new AuditLog(p).append({ event: "one" });
  new AuditLog(p).append({ event: "two" });
  assert.equal(verifyLog(p).ok, true);
  assert.equal(new AuditLog(p).entries().length, 2);
});
