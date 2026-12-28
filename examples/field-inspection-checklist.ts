/**
 * B2B field inspection and QA checklist, worked example.
 *
 * A notional industrial inspection on AI glasses. The inspector walks a
 * multi-step checklist hands free. Every photo capture and every pass/fail
 * sign-off needs an explicit confirmation from the inspector first. A wearer
 * pause and a bystander consent withdrawal in the middle of the job refuse
 * capture, are logged, and the job continues only after an explicit
 * confirmation by the named stop owner.
 *
 * All site, asset and job IDs are notional. The run is scripted, so the
 * confirmations below stand in for the inspector's tap or voice confirmation.
 *
 * Run: npm run build && node dist/examples/field-inspection-checklist.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GlassesStopController } from "../src/controller.js";
import { verifyLog } from "../src/audit.js";

const AGENT_ID = "field-inspection";
const STOP_OWNER = "Riley Chen"; // notional site supervisor and named stop owner
const INSPECTOR = "inspector";
const JOB = {
  job_id: "NOTIONAL-JOB-2041",
  site_id: "NOTIONAL-SITE-07",
  asset_id: "NOTIONAL-ASSET-PANEL-3B",
};

const CHECKLIST: [string, string, string][] = [
  ["safety gear check", "sign_off", "pass"],
  ["panel serial capture", "photo", "captured"],
  ["torque and seal verification", "sign_off", "pass"],
  ["final sign-off", "sign_off", "pass"],
];

class Inspection {
  n = 0;
  failures: string[] = [];
  constructor(public g: GlassesStopController, public out: (line: string) => void) {}

  line(label: string, value: string): void {
    this.n += 1;
    this.out(`${String(this.n).padStart(2)}. ${label.padEnd(40)} ${value}`);
  }

  expect(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.failures.push(`${what}: expected ${String(want)}, got ${String(got)}`);
  }

  log(event: string, fields: Record<string, unknown>): void {
    const body = { event, agent_id: AGENT_ID, stop_owner: STOP_OWNER, state: this.g.state, ...JOB, ...fields };
    if (this.g.audit.append(body) === null) this.failures.push(`could not write ${event} to the job record`);
  }

  photo(step: string, confirmed: boolean): [boolean, string] {
    if (!confirmed) {
      this.log("confirmation_missing", { step, action: "capture_photo", allowed: false, by: INSPECTOR,
        reason: "no explicit confirmation before photo capture" });
      return [false, "confirmation_missing"];
    }
    const d = this.g.checkCapture("camera", { step, ...JOB }, JOB.job_id);
    if (d.allowed) this.log("inspection_photo_captured", { step, by: INSPECTOR, allowed: true });
    return [d.allowed, d.code];
  }

  signOff(step: string, result: string, confirmed: boolean): [boolean, string] {
    if (!confirmed) {
      this.log("confirmation_missing", { step, action: "sign_off", allowed: false, by: INSPECTOR,
        reason: "no explicit confirmation before sign-off" });
      return [false, "confirmation_missing"];
    }
    if (this.g.state === "HARD_STOP") {
      this.log("inspection_sign_off_refused", { step, by: INSPECTOR, allowed: false, reason: "hard stop is on" });
      return [false, "hard_stop"];
    }
    this.log("inspection_sign_off", { step, result, by: INSPECTOR, allowed: true, confirmed: true });
    return [true, "signed_off"];
  }
}

export function run(stateDir: string, out: (line: string) => void = console.log): number {
  const g = new GlassesStopController(AGENT_ID, { stopOwner: STOP_OWNER, allow: ["show_cue"], stateDir });
  const job = new Inspection(g, out);
  out("B2B field inspection checklist (notional site, asset and job IDs)");
  out(`job ${JOB.job_id}  site ${JOB.site_id}  asset ${JOB.asset_id}`);
  out(`stop owner: ${STOP_OWNER}`);
  out("");
  job.log("inspection_started", { by: INSPECTOR });

  g.grantConsent("camera", STOP_OWNER, "notional panel inspection photos", { minutes: 60 });
  job.line("camera consent for this job", "granted by " + STOP_OWNER);

  let [step, , result] = CHECKLIST[0];
  let [ok, code] = job.signOff(step, result, false);
  job.line(`${step}: sign-off, no confirm`, `REFUSED  ${code}`);
  job.expect("sign-off without confirmation", `${ok}|${code}`, "false|confirmation_missing");
  [ok, code] = job.signOff(step, result, true);
  job.line(`${step}: inspector confirms`, `SIGNED   ${result}`);
  job.expect("sign-off with confirmation", ok, true);

  step = CHECKLIST[1][0];
  [ok, code] = job.photo(step, false);
  job.line(`${step}: photo, no confirm`, `REFUSED  ${code}`);
  job.expect("photo without confirmation", `${ok}|${code}`, "false|confirmation_missing");

  g.pauseCapture(INSPECTOR, "wearer paused: colleague walking through the panel area");
  job.line("wearer pauses capture", `state ${g.state}`);
  [ok, code] = job.photo(step, true);
  job.line(`${step}: photo while paused`, `REFUSED  ${code}`);
  job.expect("photo while paused", `${ok}|${code}`, "false|capture_paused");

  let d = g.resumeCapture("agent", "agent tries to resume");
  job.line("agent tries to resume", `REFUSED  ${d.code}`);
  job.expect("resume by agent", d.allowed, false);

  d = g.resumeCapture(STOP_OWNER, "inspector confirmed the area is clear");
  job.line("stop owner confirms and resumes", `state ${g.state}`);
  job.expect("resume by stop owner", `${d.allowed}|${g.state}`, "true|ACTIVE");

  [ok, code] = job.photo(step, true);
  job.line(`${step}: inspector confirms`, ok ? "CAPTURED" : `REFUSED  ${code}`);
  job.expect("photo after confirmed resume", ok, true);

  g.withdrawConsent("camera", "bystander", "bystander withdrew consent");
  job.line("bystander withdraws consent", "camera consent withdrawn");
  [ok, code] = job.photo("torque and seal photo", true);
  job.line("torque and seal photo", `REFUSED  ${code}`);
  job.expect("photo after consent withdrawal", `${ok}|${code}`, "false|no_consent");

  job.log("consent_reconfirm_requested", { by: INSPECTOR, reason: "ask the bystander to confirm again" });
  g.grantConsent("camera", STOP_OWNER, "bystander confirmed consent again", { minutes: 60 });
  job.line("bystander confirms consent again", "granted by " + STOP_OWNER);
  [ok, code] = job.photo("torque and seal photo", true);
  job.line("torque and seal photo", ok ? "CAPTURED" : `REFUSED  ${code}`);
  job.expect("photo after consent confirmed again", ok, true);

  for (const [s, , r] of CHECKLIST.slice(2)) {
    [ok, code] = job.signOff(s, r, true);
    job.line(`${s}: inspector confirms`, ok ? `SIGNED   ${r}` : `REFUSED  ${code}`);
    job.expect(`${s} sign-off`, ok, true);
  }

  job.log("inspection_completed", { by: INSPECTOR });
  job.line("inspection completed", "job record closed");

  const v = verifyLog(g.logPath);
  job.line("job record", `${v.message},  entries: ${g.audit.entries().length}`);
  job.expect("job record chain", v.ok, true);
  out("");
  if (job.failures.length) {
    out("Inspection example failed:");
    for (const f of job.failures) out("  " + f);
    return 1;
  }
  out(`Inspection example passed. Job record: ${g.logPath}`);
  return 0;
}

function main(): number {
  const folder = process.argv[2] ?? ".glasses_stop_inspection";
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  return run(folder);
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(here)) {
  process.exitCode = main();
}
