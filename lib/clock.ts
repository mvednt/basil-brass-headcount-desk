import { getConfig } from "./config";
import type { Db } from "./db/driver";
import { getStates, setStates } from "./state";

/**
 * Virtual clock.
 *
 * Every instant the system persists is UTC epoch milliseconds read from here,
 * never from `Date.now()` directly. That is what makes a 45- or 120-minute
 * RSVP window demonstrable in a review, and what makes the timing tests
 * deterministic.
 *
 * The clock is stored rather than held in memory so that a restart, a second
 * serverless instance and the scheduler all agree on what time it is.
 *
 *   now = anchorVirtual + (realNow - anchorReal) * rate
 *
 * rate 1 (the default) tracks real time and still allows jumps forward.
 * rate 0 freezes the clock, which is what the unit tests use.
 *
 * The clock is a demonstration device and belongs to Simulation mode alone.
 * A deployment that can send real email always reads real time, whatever is
 * stored: an anchor left behind by an earlier demo would otherwise put a
 * genuine RSVP deadline days in the past, and every invitation would quote
 * it to a real guest.
 */

export interface ClockState {
  mode: "virtual" | "real";
  anchorRealMs: number;
  anchorVirtualMs: number;
  rate: 0 | 1;
}

const K_MODE = "clock.mode";
const K_ANCHOR_REAL = "clock.anchor_real_ms";
const K_ANCHOR_VIRTUAL = "clock.anchor_virtual_ms";
const K_RATE = "clock.rate";

export async function getClockState(db: Db): Promise<ClockState> {
  if (!getConfig().isSimulation) return realClockState();

  const state = await getStates(db, [K_MODE, K_ANCHOR_REAL, K_ANCHOR_VIRTUAL, K_RATE]);
  const mode = state.get(K_MODE);
  const ar = state.get(K_ANCHOR_REAL);
  const av = state.get(K_ANCHOR_VIRTUAL);
  const rate = state.get(K_RATE);

  if (!mode || ar === undefined || av === undefined) {
    const real = Date.now();
    const initial: ClockState = {
      mode: "virtual",
      anchorRealMs: real,
      anchorVirtualMs: real,
      rate: 1,
    };
    await writeClockState(db, initial);
    return initial;
  }

  return {
    mode: mode === "real" ? "real" : "virtual",
    anchorRealMs: Number(ar),
    anchorVirtualMs: Number(av),
    rate: rate === "0" ? 0 : 1,
  };
}

function realClockState(): ClockState {
  const real = Date.now();
  return { mode: "real", anchorRealMs: real, anchorVirtualMs: real, rate: 1 };
}

/** True when the clock may be moved by hand. */
export function clockIsAdjustable(): boolean {
  return getConfig().isSimulation;
}

async function writeClockState(db: Db, s: ClockState): Promise<void> {
  await setStates(
    db,
    [
      { key: K_MODE, value: s.mode },
      { key: K_ANCHOR_REAL, value: String(s.anchorRealMs) },
      { key: K_ANCHOR_VIRTUAL, value: String(s.anchorVirtualMs) },
      { key: K_RATE, value: String(s.rate) },
    ],
    Date.now(),
  );
}

export function computeNow(s: ClockState, realNowMs = Date.now()): number {
  if (s.mode === "real") return realNowMs;
  return s.anchorVirtualMs + (realNowMs - s.anchorRealMs) * s.rate;
}

/** The only sanctioned source of "now" anywhere in the engine. */
export async function now(db: Db): Promise<number> {
  return computeNow(await getClockState(db));
}

/** Jumps the virtual clock forward. Returns the new virtual now. */
export async function advanceClock(db: Db, deltaMs: number): Promise<number> {
  if (!clockIsAdjustable()) {
    throw new Error("The clock cannot be moved while a real mail transport is active.");
  }
  const s = await getClockState(db);
  const virtualNow = computeNow(s);
  const next: ClockState = {
    ...s,
    mode: "virtual",
    anchorRealMs: Date.now(),
    anchorVirtualMs: virtualNow + deltaMs,
  };
  await writeClockState(db, next);
  return next.anchorVirtualMs;
}

/** rate 0 freezes; rate 1 resumes tracking real time. */
export async function setClockRate(db: Db, rate: 0 | 1): Promise<void> {
  const s = await getClockState(db);
  await writeClockState(db, {
    ...s,
    anchorRealMs: Date.now(),
    anchorVirtualMs: computeNow(s),
    rate,
  });
}

/** Pins the virtual clock to an exact instant. Used by tests and the seeder. */
export async function setClockTo(db: Db, virtualMs: number, rate: 0 | 1 = 0): Promise<void> {
  await writeClockState(db, {
    mode: "virtual",
    anchorRealMs: Date.now(),
    anchorVirtualMs: virtualMs,
    rate,
  });
}

export const MINUTE_MS = 60_000;
export const minutes = (n: number) => n * MINUTE_MS;
