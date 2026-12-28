import type { GlassesAdapter } from "./base.js";
import { BrilliantLabsAdapter, EvenG2Adapter, MemoMindAdapter, MentraOSAdapter, SimulatorAdapter } from "./stubs.js";
import { EvenHubAdapter } from "./evenHub.js";

export * from "./base.js";
export * from "./stubs.js";
export * from "./evenHub.js";
export * from "./evenHubSimulator.js";

export const ADAPTERS: Record<string, new () => GlassesAdapter> = {
  simulator: SimulatorAdapter,
  memomind: MemoMindAdapter,
  "even-g2": EvenG2Adapter,
  mentraos: MentraOSAdapter,
  brilliant: BrilliantLabsAdapter,
};

export const SDK_ADAPTERS: Record<string, new () => GlassesAdapter> = {
  "even-hub": EvenHubAdapter,
};

export function getAdapter(name: string): GlassesAdapter {
  const cls = ADAPTERS[name];
  if (!cls) throw new Error(`unknown adapter '${name}'. Choose one of: ${Object.keys(ADAPTERS).join(", ")}`);
  return new cls();
}
