// SPDX-License-Identifier: MIT
// Pure deterministic BigInt & IEEE-754 utilities for agent-fun/bars-replay/v1.

import { BPS, type Bar, type BarsState } from './vendor/makefun-bars.ts';

export const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const FNV64_MASK = 0xffffffffffffffffn;

/** Update an FNV-1a 64-bit hash over an ASCII string deterministically. */
export function fnv1a64(input: string, seed: bigint = FNV64_OFFSET): bigint {
  let h = seed;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i) & 0xff);
    h = (h * FNV64_PRIME) & FNV64_MASK;
  }
  return h;
}

/** Build the canonical bar fingerprint line matching t|o|c|o_depth|c_depth. */
export function barSignature(bar: Bar): string {
  const od = bar.o_depth[0] ?? '0';
  const cd = bar.c_depth[0] ?? '0';
  return `${bar.t}|${bar.o}|${bar.c}|${od}|${cd}`;
}

/** Parse a lowercase base-36 integer string into a non-negative bigint. */
export function parseBase36BigInt(text: string): bigint {
  let acc = 0n;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let digit = -1;
    if (code >= 48 && code <= 57) digit = code - 48;
    else if (code >= 97 && code <= 122) digit = code - 87;
    else throw new Error(`Invalid base36 digit in "${text}"`);
    acc = acc * 36n + BigInt(digit);
  }
  return acc;
}

/** Integer basis-point difference: ((num / den) - 1) * 10000 in IEEE-754 float64. */
export function bpsDelta(num: number, den: number): number {
  if (den <= 0) return 0;
  return ((num / den) - 1) * 10000;
}

/** Effective 1-hop harmonic pool depth from c_depth[] in quote units. */
export function effectiveDepth(depths: readonly string[], quoteScale: number): bigint {
  if (depths.length === 0) return 1n;
  const scaleFactor = 10n ** BigInt(quoteScale);
  const usdcRaw = 1_000_000n;
  if (depths.length === 1) {
    const d = BigInt(depths[0]!);
    return d > 0n ? (d * scaleFactor) / usdcRaw : 1n;
  }
  let prod = 1n;
  for (const raw of depths) prod *= BigInt(raw);
  let sum = 0n;
  for (let i = 0; i < depths.length; i++) {
    let comp = 1n;
    for (let j = 0; j < depths.length; j++) {
      if (j !== i) comp *= BigInt(depths[j]!);
    }
    sum += comp;
  }
  if (sum <= 0n) return 1n;
  const combined = (prod * scaleFactor) / (sum * usdcRaw);
  return combined > 0n ? combined : 1n;
}

/** Scale a bigint by a fractional target in [0, 1] using 10,000-bps integer math. */
export function scaleByBps(amount: bigint, bps: number): bigint {
  if (bps <= 0 || amount <= 0n) return 0n;
  return (amount * BigInt(Math.round(bps))) / BPS;
}

/** Safe minimum of two bigints. */
export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Safe maximum of two bigints. */
export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** Compute depth-aware sliced buy notional (in quote units), respecting cash, min notional, and weight cap. */
export function computeSlicedBuy(
  state: BarsState,
  symbol: string,
  targetWeightBps: number,
  impactCapBps: number,
  maxSliceBps: number,
): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const cash = state.cash;
  if (cash < minNotional) return 0n;

  const held = state.positions.get(symbol);
  const heldQty = held?.qty ?? 0n;
  const posVal = state.value(symbol, heldQty);
  const targetVal = scaleByBps(state.equity, targetWeightBps);
  const need = targetVal - posVal;
  if (need < minNotional) return 0n;

  const latest = state.latest.get(symbol);
  if (latest === undefined) return 0n;
  const poolDepth = effectiveDepth(latest.c_depth, state.hello.capital.quote_scale);
  const depthCap = (poolDepth * BigInt(Math.round(impactCapBps * 100))) / (BPS * 100n);
  const eqCap = scaleByBps(state.equity, maxSliceBps);
  const sliceCap = maxBig(minNotional, minBig(depthCap, eqCap));

  const weightRoom = state.weightRoom(symbol);
  let amt = minBig(minBig(need, cash), minBig(sliceCap, weightRoom));

  // Avoid leaving tiny unspendable dust (< 2x min notional) when topping up to full target
  const dustFloor = minNotional * 2n;
  if (
    cash - amt < dustFloor &&
    need >= cash &&
    cash <= weightRoom &&
    cash <= maxBig(depthCap, eqCap) * 2n
  ) {
    amt = cash;
  }

  return amt >= minNotional ? amt : 0n;
}

/** Compute depth-aware sliced sell quantity (in asset units), respecting min notional for partial sells. */
export function computeSlicedSell(
  state: BarsState,
  symbol: string,
  impactCapBps: number,
  maxSliceBps: number,
  urgent: boolean,
): bigint {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty <= 0n) return 0n;
  const qty = held.qty;
  const posVal = state.value(symbol, qty);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const latest = state.latest.get(symbol);
  if (latest === undefined || posVal <= 0n) return qty;

  const multNum = urgent ? 260n : 130n;
  const poolDepth = effectiveDepth(latest.c_depth, state.hello.capital.quote_scale);
  const depthCap = (poolDepth * BigInt(Math.round(impactCapBps * 100)) * multNum) / (BPS * 10000n);
  const eqCap = (scaleByBps(state.equity, maxSliceBps) * multNum) / 100n;
  const capVal = maxBig(minNotional * 5n, minBig(depthCap, eqCap));

  if (posVal <= capVal || posVal - capVal < minNotional * 2n) {
    return qty;
  }

  const sliceQty = (qty * capVal) / posVal;
  if (sliceQty <= 0n || sliceQty >= qty) return qty;
  const sliceVal = state.value(symbol, sliceQty);
  const remVal = state.value(symbol, qty - sliceQty);
  if (sliceVal < minNotional || remVal < minNotional) return qty;
  return sliceQty;
}
