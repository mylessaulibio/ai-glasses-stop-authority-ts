/**
 * Small client for the official Even Hub simulator automation API.
 *
 * `@evenrealities/evenhub-simulator` 0.9.5 opens a local HTTP automation
 * server when started with `--automation-port`. This client checks the
 * simulator is up (GET /api/ping), sends a touchpad action (POST /api/input),
 * reads the app console (GET /api/console), and pulls Even Hub events that a
 * probe app printed as "PROBE_EVENT <json>".
 *
 * It only connects to the local machine. Simulator only, not physical glasses.
 */

export const ACTIONS = ["up", "down", "click", "double_click", "long_press", "long_press_release", "context_menu"] as const;
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
export const EVENT_PREFIX = "PROBE_EVENT ";

export class SimulatorError extends Error {}

export interface ConsoleEntry {
  id?: number;
  message?: unknown;
  [key: string]: unknown;
}

export class EvenHubSimulatorClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;

  constructor(baseUrl = "http://127.0.0.1:9898", timeoutMs = 5000) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("the simulator client only connects to a local http address");
    }
    if (parsed.protocol !== "http:" || !LOCAL_HOSTS.includes(parsed.hostname)) {
      throw new Error("the simulator client only connects to a local http address");
    }
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  private async call(method: string, pathname: string, body?: unknown): Promise<string> {
    try {
      const res = await fetch(this.baseUrl + pathname, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return await res.text();
    } catch (err) {
      throw new SimulatorError(`simulator request failed: ${err instanceof Error ? err.constructor.name : "Error"}`);
    }
  }

  async ping(): Promise<boolean> {
    return (await this.call("GET", "/api/ping")).trim() === "pong";
  }

  async sendInput(action: string): Promise<Record<string, unknown>> {
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`unknown simulator action '${action}'. Choose one of: ${ACTIONS.join(", ")}`);
    }
    const raw = await this.call("POST", "/api/input", { action });
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { ok: false };
    }
  }

  async consoleEntries(sinceId: number | null = null): Promise<ConsoleEntry[]> {
    const pathname = sinceId === null ? "/api/console" : `/api/console?since_id=${Math.trunc(sinceId)}`;
    const data = JSON.parse(await this.call("GET", pathname));
    const entries = data && typeof data === "object" && Array.isArray(data.entries) ? data.entries : [];
    return entries.filter((e: unknown) => e !== null && typeof e === "object");
  }

  static eventsFromConsole(entries: ConsoleEntry[], prefix = EVENT_PREFIX): unknown[] {
    const events: unknown[] = [];
    for (const entry of entries) {
      const message = entry.message;
      if (typeof message === "string" && message.startsWith(prefix)) {
        try {
          events.push(JSON.parse(message.slice(prefix.length)));
        } catch {
          // ignore lines that are not JSON
        }
      }
    }
    return events;
  }
}
