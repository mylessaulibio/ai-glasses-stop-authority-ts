/** Stop control, consent gating and agent action cutoff for AI glasses apps. */
export { GlassesStopController, loadConfig, DEFAULT_CAPTURE_ACTIONS, CONFIG_FILE } from "./controller.js";
export type { GlassesDecision, ControllerOptions } from "./controller.js";
export { StateStore, STATES, EVENTS } from "./states.js";
export type { GlassesState, GlassesEvent } from "./states.js";
export { ConsentStore, CAPTURE_KINDS } from "./consent.js";
export { AuditLog, verifyLog, payloadDigest, GENESIS } from "./audit.js";
export type { VerifyResult } from "./audit.js";
export { StopAuthority } from "./stopAuthority.js";
export { canonical, pyFloat } from "./canonical.js";
export { runConformance, formatReport, SCENARIOS, CONFORM_ADAPTERS, ConformError } from "./conformance.js";
export { runDemo } from "./demo.js";
export * from "./adapters/index.js";
export { VERSION } from "./version.js";
