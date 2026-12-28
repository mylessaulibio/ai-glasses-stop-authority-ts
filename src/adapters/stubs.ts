/** Brand and terminal simulator adapters. Brand stubs are not tested on hardware. */
import type { GlassesEvent } from "../states.js";
import { StubAdapter, mapKey } from "./base.js";

type Map = Record<string, GlassesEvent>;

export class SimulatorAdapter extends StubAdapter {
  override readonly name = "simulator";
  override readonly hardwareTested = false;
  override readonly eventMap: Map = {
    [mapKey("event", "pause")]: "pause_capture",
    [mapKey("event", "resume")]: "resume_capture",
    [mapKey("event", "stop")]: "hard_stop",
    [mapKey("event", "lift")]: "lift",
  };
}

/** Even Realities G2 adapter stub. Event names are notional. */
export class EvenG2Adapter extends StubAdapter {
  override readonly name = "even-g2";
  override readonly hardwareTested = false;
  override readonly eventMap: Map = {
    [mapKey("event", "touchpad_long_press")]: "pause_capture",
    [mapKey("event", "touchpad_double_tap")]: "resume_capture",
    [mapKey("event", "ring_long_press")]: "hard_stop",
    [mapKey("event", "ring_double_press")]: "lift",
  };
}

/** MemoMind adapter stub. Event names are notional. */
export class MemoMindAdapter extends StubAdapter {
  override readonly name = "memomind";
  override readonly hardwareTested = false;
  override readonly eventMap: Map = {
    [mapKey("event", "temple_long_press")]: "pause_capture",
    [mapKey("event", "temple_tap")]: "resume_capture",
    [mapKey("event", "button_stop")]: "hard_stop",
    [mapKey("command", "pause")]: "pause_capture",
    [mapKey("command", "resume")]: "resume_capture",
    [mapKey("command", "stop")]: "hard_stop",
    [mapKey("command", "lift")]: "lift",
  };
}

/** MentraOS adapter stub. Event names are notional. */
export class MentraOSAdapter extends StubAdapter {
  override readonly name = "mentraos";
  override readonly hardwareTested = false;
  override readonly eventMap: Map = {
    [mapKey("event", "button_press")]: "pause_capture",
    [mapKey("event", "button_double_press")]: "resume_capture",
    [mapKey("event", "button_long_press")]: "hard_stop",
    [mapKey("phrase", "stop")]: "hard_stop",
    [mapKey("phrase", "pause capture")]: "pause_capture",
    [mapKey("command", "lift")]: "lift",
  };
}

/** Brilliant Labs adapter stub. Event names are notional. */
export class BrilliantLabsAdapter extends StubAdapter {
  override readonly name = "brilliant";
  override readonly hardwareTested = false;
  override readonly eventMap: Map = {
    [mapKey("event", "button_press")]: "pause_capture",
    [mapKey("event", "button_double_press")]: "resume_capture",
    [mapKey("event", "button_long_press")]: "hard_stop",
    [mapKey("event", "tap_triple")]: "lift",
  };
}
