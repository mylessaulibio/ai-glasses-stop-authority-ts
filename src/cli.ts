#!/usr/bin/env node
/** Command line: ai-glasses-stop {demo,conform,status,pause,resume,stop,lift,consent,verify-log} */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GlassesStopController, loadConfig } from "./controller.js";
import { runDemo } from "./demo.js";
import { verifyLog } from "./audit.js";
import { ConformError, formatReport, runConformance } from "./conformance.js";
import { VERSION } from "./version.js";

const DEFAULT_STATE_DIR = ".glasses_stop";

interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  const takesValue = new Set(["adapter", "state-dir", "agent", "owner", "output", "audit-log", "work-dir",
    "simulator-url", "by", "reason", "purpose", "minutes"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      if (eq >= 0) out.flags[name] = a.slice(eq + 1);
      else if (takesValue.has(name)) {
        const v = argv[++i];
        if (v === undefined) throw new Error(`option --${name} needs a value`);
        out.flags[name] = v;
      } else out.flags[name] = true;
    } else out._.push(a);
  }
  return out;
}

const HELP = `ai-glasses-stop ${VERSION}

Stop control, consent gating and agent action cutoff for AI glasses apps.

Usage: ai-glasses-stop <command> [options]

Commands:
  demo         run the demo, no glasses needed (--adapter simulator|memomind|even-g2|mentraos|brilliant)
  conform      run the stop and consent conformance check (exit 0 only if all pass)
               --adapter mock|simulator|memomind|even-g2|mentraos|brilliant|even-hub
               --json  --output <file>  --audit-log <file>  --work-dir <dir>
               --simulator-url <url>   live Even Hub simulator for --adapter even-hub
  verify-log   check the hash chain of an audit log: verify-log <path>
  status       show state, consent and whether the stop is on
  pause        anyone pauses capture (--by <name>)
  resume       stop owner resumes capture (--by <name>)
  stop         anyone pulls the hard stop (--by <name>)
  lift         stop owner lifts the hard stop (--by <name>)
  consent      grant or withdraw consent: consent grant <kind> --by <name> [--minutes N]
               consent withdraw <kind> --by <name>

State options: --state-dir <dir>  --agent <id>  --owner "Full Name"
`;

function str(args: Args, name: string): string | null {
  const v = args.flags[name];
  return typeof v === "string" ? v : null;
}

function controller(args: Args): GlassesStopController {
  const stateDir = str(args, "state-dir") ?? DEFAULT_STATE_DIR;
  const cfg = loadConfig(stateDir);
  const agent = str(args, "agent") ?? (typeof cfg.agent_id === "string" ? cfg.agent_id : null) ?? "glasses-assistant";
  const savedOwner = typeof cfg.stop_owner === "string" ? cfg.stop_owner : null;
  const ownerFlag = str(args, "owner");
  if (ownerFlag && savedOwner && ownerFlag !== savedOwner) {
    throw new Error(`this state folder already names '${savedOwner}' as the stop owner; --owner cannot change it`);
  }
  const owner = savedOwner ?? ownerFlag;
  if (!owner) throw new Error('name the stop owner once with --owner "Full Name" (a named person, not a team)');
  const extra: { captureActions?: string[] } = {};
  if (Array.isArray(cfg.capture_actions)) extra.captureActions = cfg.capture_actions as string[];
  return new GlassesStopController(agent, { stopOwner: owner, allow: ["show_cue", "capture_photo"], stateDir, ...extra });
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const cmd = args._[0];
  if (!cmd || args.flags.help || cmd === "help" || cmd === "--help") {
    console.log(HELP);
    return cmd ? 0 : 1;
  }
  if (args.flags.version) {
    console.log(VERSION);
    return 0;
  }

  try {
    if (cmd === "demo") {
      const adapter = str(args, "adapter") ?? "simulator";
      if (!["simulator", "memomind", "even-g2", "mentraos", "brilliant"].includes(adapter)) {
        console.error(`demo: unknown adapter '${adapter}'`);
        return 2;
      }
      return runDemo(adapter, str(args, "state-dir"));
    }

    if (cmd === "conform") {
      const adapter = str(args, "adapter") ?? "mock";
      let report: Record<string, any>;
      try {
        report = await runConformance(adapter, {
          workDir: str(args, "work-dir") ?? ".glasses_stop_conform",
          auditLog: str(args, "audit-log"),
          simulatorUrl: str(args, "simulator-url"),
        });
      } catch (err) {
        if (err instanceof ConformError) {
          console.error(`conform: ${err.message}`);
          return 2;
        }
        throw err;
      }
      const text = JSON.stringify(report, null, 2);
      const output = str(args, "output");
      if (output) fs.writeFileSync(output, text + "\n");
      console.log(args.flags.json ? text : formatReport(report));
      return report.all_passed ? 0 : 1;
    }

    if (cmd === "verify-log") {
      const p = args._[1] ?? controller(args).logPath;
      const v = verifyLog(p);
      console.log(v.message);
      return v.ok ? 0 : 1;
    }

    const g = controller(args);
    if (cmd === "status") {
      const s = g.status();
      console.log(`agent: ${s.agent_id}`);
      console.log(`stop owner: ${s.stop_owner}`);
      console.log(`state: ${s.state}`);
      if (!s.state_file_readable) console.log(`note: ${s.problem}; treated as HARD_STOP`);
      console.log(`stop-authority stopped: ${s.stop_authority_killed}`);
      const consent = s.consent as Record<string, any>;
      if (consent.unreadable) console.log("consent: unreadable; treated as no consent");
      else {
        for (const kind of ["camera", "microphone", "recording", "upload"]) {
          const entry = consent[kind];
          if (entry && typeof entry === "object" && entry.granted === true) {
            console.log(`consent ${kind}: granted` + (entry.expires_at ? ", with an expiry time" : ""));
          } else console.log(`consent ${kind}: not granted`);
        }
      }
      console.log(`audit log: ${s.log}`);
      return 0;
    }

    const by = str(args, "by");
    const reason = str(args, "reason") ?? "";
    let d;
    if (cmd === "pause" || cmd === "resume" || cmd === "stop" || cmd === "lift") {
      if (!by) {
        console.error(`--by is required`);
        return 2;
      }
      if (cmd === "pause") d = g.pauseCapture(by, reason);
      else if (cmd === "resume") d = g.resumeCapture(by, reason);
      else if (cmd === "stop") d = g.hardStop(by, reason);
      else d = g.lift(by, reason);
    } else if (cmd === "consent") {
      const sub = args._[1];
      const kind = args._[2];
      if (!by || !kind || (sub !== "grant" && sub !== "withdraw")) {
        console.error("usage: consent grant|withdraw <kind> --by <name>");
        return 2;
      }
      if (sub === "grant") {
        const minutes = str(args, "minutes");
        d = g.grantConsent(kind, by, str(args, "purpose") ?? "", { minutes: minutes === null ? null : Number(minutes) });
      } else d = g.withdrawConsent(kind, by);
    } else {
      console.error(`unknown command '${cmd}'`);
      console.log(HELP);
      return 1;
    }
    console.log(`${d.code}: ${d.reason}; state ${g.state}`);
    return d.allowed ? 0 : 2;
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
}

function isEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    // Resolve symlinks so the npm bin shim (node_modules/.bin/ai-glasses-stop) counts as this file.
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().then((code) => { process.exitCode = code; });
}
