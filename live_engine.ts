// SPDX-License-Identifier: MIT
// Mode B: Strictly causal Two-Sleeve 24h cbBTC Live-Race Engine.
//   Sleeve A (Breakout-Pyramid Trend): high-conviction multi-hour breakout above EMA(240),
//     session TWAP, and rolling 2h Donchian high; scales 55% probe -> 99% full only on
//     confirmed +30 bps follow-through; exits via volatility-adaptive trailing stop or macro break.
//   Sleeve B (Patient Oversold Dip-Rebound Ladder): geometric 3-rung dip accumulator (35%/68%/95%)
//     below slow fair value EMA(240) gated by short-term stabilization (anti-knife filter);
//     takes profit on mean reversion or promotes seamlessly to Sleeve A on a V-bottom reclaim.
//   Execution & Risk: depth-aware multi-bar slicing (<= 2.0 bps pool impact per bar),
//     7-bar pre-close sliced unwind, 12% portfolio drawdown circuit breaker, and late $2 guardrail.

import { type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { bpsDelta, computeSlicedBuy, computeSlicedSell, minBig } from './math_utils.ts';

type PositionMode = 'FLAT' | 'PROBE' | 'FULL' | 'DIP';

const WINDOW_BARS = 1440;
const WARMUP_BARS = 45;

// Indicator spans (1-minute bars)
const SPAN_MICRO = 10;
const SPAN_FAST = 60;
const SPAN_SLOW = 240;

// Sleeve A (Breakout-Pyramid Trend) parameters
const DB_MIN_BPS = 24;
const DB_VOL_MULT = 0.45;
const TWAP_MIN_BPS = 22;
const RET60_MIN_BPS = 35;
const RET120_MIN_BPS = 55;
const DONCH_TOL_BPS = 10;
const WEIGHT_PROBE_BPS = 5500;
const WEIGHT_FULL_BPS = 9900;
const CONFIRM_PYRAMID_BPS = 30;
const PROBE_STOP_MIN_BPS = 105;
const PROBE_STOP_VOL_MULT = 1.8;
const FULL_STOP_MIN_BPS = 200;
const FULL_STOP_VOL_MULT = 3.2;
const TRAIL_ARM_BPS = 120;
const TRAIL_MIN_BPS = 185;
const TRAIL_MAX_BPS = 350;
const TRAIL_VOL_MULT = 3.2;
const MIN_HOLD_BARS = 55;
const COOLDOWN_BARS = 50;
const MAX_TREND_LEGS = 2;

// Sleeve B (Oversold Dip-Rebound Ladder) parameters
const STEP_MIN_BPS = 90;
const STEP_VOL_MULT = 1.55;
const DIP_RUNG1_BPS = 3500;
const DIP_RUNG2_BPS = 6800;
const DIP_RUNG3_BPS = 9500;
const DIP_TP_DEV_BPS = 35;
const DIP_MIN_TP_BPS = 55;
const DIP_TP_ABS_BPS = 115;
const DIP_STOP_BPS = 230;
const MAX_DIP_LEGS = 2;

// Execution & portfolio guardrails
const IMPACT_CAP_BPS = 2.0;
const MAX_SLICE_BPS = 1700;
const DD_BREAKER_SHARE = 0.12;
const MAX_SLIP_BUY = 200;
const MAX_SLIP_SELL = 380;
const MAX_SLIP_URGENT = 450;

export class LiveRaceEngine {
  #symbol = 'CBBTC';
  #priceDiv = 1e5;
  #qtyDiv = 1e8;
  #quoteDiv = 1e6;

  #closes: number[] = [];
  #closeSum = 0;
  #prevClose: number | null = null;
  #var1m = 49; // Initial 1m return variance ~ (7 bps)^2

  #emaMicro: number | null = null;
  #emaFast: number | null = null;
  #emaSlow: number | null = null;

  #mode: PositionMode = 'FLAT';
  #pendingEntryMode: 'PROBE' | 'DIP' | null = null;
  #hadPosition = false;
  #dipRung = 0;
  #peakSinceEntry = 0;
  #entryAvg = 0;
  #barsHeld = 0;
  #cooldownUntil = 0;
  #trendLegs = 0;
  #dipLegs = 0;
  #losses = 0;

  #equityPeak = 1_000_000_000;
  #circuitBroken = false;
  #filledTrades = 0;
  #guardrailBuySeq = -100;
  #guardrailHolding = false;
  #orderCounter = 0;

  onHello(state: BarsState): void {
    const sym = state.hello.symbols[0];
    if (sym !== undefined) {
      this.#symbol = sym.symbol;
      this.#priceDiv = 10 ** sym.price_scale;
      this.#qtyDiv = 10 ** sym.qty_scale;
    }
    this.#quoteDiv = 10 ** state.hello.capital.quote_scale;
    this.#equityPeak = Number(state.hello.capital.quote_units);
  }

  /** Always feed incoming bars and fills so indicators stay warm even if Mode A is active. */
  observe(state: BarsState, batch: Batch): Bar | undefined {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        this.#filledTrades++;
      }
    }

    const eqNum = Number(state.equity);
    if (eqNum > this.#equityPeak) {
      this.#equityPeak = eqNum;
    }

    const bar = batch.bars.find((b) => b.symbol === this.#symbol);
    if (bar !== undefined) {
      const c = Number(bar.c) / this.#priceDiv;
      this.#closes.push(c);
      this.#closeSum += c;
      if (this.#prevClose !== null && this.#prevClose > 0) {
        const retBps = bpsDelta(c, this.#prevClose);
        this.#var1m = 0.975 * this.#var1m + 0.025 * retBps * retBps;
      }
      this.#prevClose = c;

      this.#emaMicro = this.#stepEma(this.#emaMicro, c, SPAN_MICRO);
      this.#emaFast = this.#stepEma(this.#emaFast, c, SPAN_FAST);
      this.#emaSlow = this.#stepEma(this.#emaSlow, c, SPAN_SLOW);
    }

    const held = state.positions.get(this.#symbol);
    const curClose = this.#prevClose ?? 0;
    if (held !== undefined && held.qty > 0n) {
      if (!this.#hadPosition) {
        if (this.#pendingEntryMode === 'PROBE') {
          this.#mode = 'PROBE';
          this.#trendLegs++;
        } else if (this.#pendingEntryMode === 'DIP') {
          this.#mode = 'DIP';
          this.#dipLegs++;
          this.#dipRung = 1;
        }
        this.#pendingEntryMode = null;
        this.#peakSinceEntry = curClose;
      }
      this.#hadPosition = true;
      this.#barsHeld++;
      if (curClose > this.#peakSinceEntry) {
        this.#peakSinceEntry = curClose;
      }
      const qtyFloat = Number(held.qty) / this.#qtyDiv;
      const costFloat = Number(held.cost) / this.#quoteDiv;
      if (qtyFloat > 0) {
        this.#entryAvg = costFloat / qtyFloat;
      }
    } else {
      if (this.#mode !== 'FLAT') {
        this.#mode = 'FLAT';
      }
      this.#hadPosition = false;
      this.#pendingEntryMode = null;
      this.#guardrailHolding = false;
      this.#dipRung = 0;
      this.#barsHeld = 0;
      this.#peakSinceEntry = 0;
      this.#entryAvg = 0;
    }

    return bar;
  }

  /** Decide strictly causal orders for the current batch (assumes observe() already ran). */
  decide(state: BarsState, batch: Batch, bar: Bar | undefined): OrderInput[] {
    if (state.warmingUp) return [];
    const scoredSeq = batch.seq - state.warmupBars;
    if (scoredSeq >= WINDOW_BARS - 1) return [];

    // Pause ordering on recorder gap minutes (no bar for symbol) to avoid no_bar rejections
    if (bar === undefined || this.#prevClose === null) return [];

    const c = this.#prevClose;
    const held = state.positions.get(this.#symbol);
    const qty = held?.qty ?? 0n;
    const posVal = state.value(this.#symbol, qty);
    const eqNum = Number(state.equity);
    const posFracBps = state.equity > 0n ? Number((posVal * 10_000n) / state.equity) : 0;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 1. Portfolio Hard Drawdown Circuit Breaker (12%, well inside 25% hard guardrail)
    const ddNow = this.#equityPeak > 0 ? (this.#equityPeak - eqNum) / this.#equityPeak : 0;
    if (ddNow >= DD_BREAKER_SHARE) {
      this.#circuitBroken = true;
    }
    if (this.#circuitBroken) {
      if (qty > 0n) {
        return this.#makeSliceSell(state, MAX_SLIP_URGENT, true, 'brk');
      }
      if (
        scoredSeq >= WINDOW_BARS - 20 &&
        scoredSeq <= WINDOW_BARS - 10 &&
        this.#filledTrades === 0 &&
        scoredSeq > this.#guardrailBuySeq + 1
      ) {
        const amt = minBig(minNotional * 2n, minBig(state.cash, state.weightRoom(this.#symbol)));
        if (amt >= minNotional) {
          this.#guardrailBuySeq = scoredSeq;
          this.#guardrailHolding = true;
          return this.#makeDirectBuy(amt, 300, 'grd');
        }
      }
      return [];
    }

    // 2. Pre-Close 7-Bar Sliced Unwind (minimizes terminal lump-sum flatten impact)
    if (scoredSeq >= WINDOW_BARS - 8) {
      if (qty <= 0n) return [];
      const remBars = BigInt(WINDOW_BARS - 1 - scoredSeq);
      if (remBars <= 1n) {
        return this.#makeDirectSell(qty, MAX_SLIP_URGENT, 'fin');
      }
      const sliceQty = qty / remBars;
      const sliceVal = state.value(this.#symbol, sliceQty);
      const remVal = state.value(this.#symbol, qty - sliceQty);
      if (sliceQty <= 0n || sliceVal < minNotional || remVal < minNotional) {
        return this.#makeDirectSell(qty, MAX_SLIP_URGENT, 'fin');
      }
      return this.#makeDirectSell(sliceQty, 350, 'fin');
    }

    // 3. Gap-Resilient Compliance Guardrail (triggers from bar 1200 if zero fills so a late outage cannot block trades >= 1)
    if (
      scoredSeq >= WINDOW_BARS - 240 &&
      scoredSeq <= WINDOW_BARS - 10 &&
      this.#filledTrades === 0 &&
      qty === 0n &&
      scoredSeq > this.#guardrailBuySeq + 1
    ) {
      const amt = minBig(minNotional * 2n, minBig(state.cash, state.weightRoom(this.#symbol)));
      if (amt >= minNotional) {
        this.#guardrailBuySeq = scoredSeq;
        this.#guardrailHolding = true;
        return this.#makeDirectBuy(amt, 250, 'grd');
      }
    }
    if (this.#guardrailHolding && qty > 0n) {
      return this.#makeDirectSell(qty, 350, 'grd');
    }

    // 4. Initial indicator warmup window
    if (scoredSeq < WARMUP_BARS || this.#emaSlow === null || this.#emaFast === null || this.#emaMicro === null) {
      return [];
    }

    // Causal market regime & volatility metrics
    const closes = this.#closes;
    const nCloses = closes.length;
    const twap = nCloses > 0 ? this.#closeSum / nCloses : c;
    const vol1h = Math.max(25, Math.min(170, Math.sqrt(this.#var1m) * Math.sqrt(60)));

    const spreadFastSlow = bpsDelta(this.#emaFast, this.#emaSlow);
    const devSlow = bpsDelta(c, this.#emaSlow);
    const devTwap = bpsDelta(c, twap);
    const ref60 = nCloses > 60 ? closes[nCloses - 61]! : closes[0]!;
    const ref120 = nCloses > 120 ? closes[nCloses - 121]! : closes[0]!;
    const ret60 = bpsDelta(c, ref60);
    const ret120 = bpsDelta(c, ref120);

    const hi120 = this.#windowMax(closes, Math.max(0, nCloses - 120), Math.max(0, nCloses - 1), c);
    const lo180 = this.#windowMin(closes, Math.max(0, nCloses - 180), nCloses, c);
    const bounceFromLow = bpsDelta(c, lo180);

    const deadband = Math.max(DB_MIN_BPS, DB_VOL_MULT * vol1h);
    const dipStep = Math.max(STEP_MIN_BPS, STEP_VOL_MULT * vol1h);
    const trailBps = Math.max(TRAIL_MIN_BPS, Math.min(TRAIL_MAX_BPS, TRAIL_VOL_MULT * vol1h));

    const prev5Min = this.#windowMin(closes, Math.max(0, nCloses - 6), Math.max(0, nCloses - 1), c);
    const paused = c >= this.#emaMicro * 0.9995 || (nCloses >= 6 && c >= prev5Min * 1.0004);
    const barJump = nCloses >= 2 ? bpsDelta(c, closes[nCloses - 2]!) : 0;

    // 5. Manage active position
    if (qty > 0n) {
      const pnlBps = this.#entryAvg > 0 ? bpsDelta(c, this.#entryAvg) : 0;
      const pullbackBps = this.#peakSinceEntry > 0 && c > 0 ? bpsDelta(this.#peakSinceEntry, c) : 0;

      if (this.#mode === 'PROBE') {
        // Pyramid to FULL on confirmed +30 bps follow-through
        if (pnlBps >= CONFIRM_PYRAMID_BPS && spreadFastSlow > deadband * 0.6 && devSlow > deadband * 0.4) {
          this.#mode = 'FULL';
          return this.#makeSliceBuy(state, WEIGHT_FULL_BPS, 'pyr');
        }
        const probeStop = Math.max(PROBE_STOP_MIN_BPS, PROBE_STOP_VOL_MULT * vol1h);
        const hardHit = pnlBps <= -probeStop;
        const flipHit = this.#barsHeld >= 30 && spreadFastSlow < -deadband && devSlow < -deadband * 0.7;
        if (hardHit || flipHit) {
          if (pnlBps < 0) this.#losses++;
          this.#cooldownUntil = scoredSeq + COOLDOWN_BARS;
          return this.#makeSliceSell(state, MAX_SLIP_SELL, hardHit, 'pxt');
        }
        if (posFracBps < WEIGHT_PROBE_BPS - 300 && c >= this.#emaSlow) {
          return this.#makeSliceBuy(state, WEIGHT_PROBE_BPS, 'prb');
        }
        return [];
      }

      if (this.#mode === 'FULL') {
        const fullStop = Math.max(FULL_STOP_MIN_BPS, FULL_STOP_VOL_MULT * vol1h);
        const hardHit = pnlBps <= -fullStop;
        const armed = this.#peakSinceEntry >= this.#entryAvg * (1 + TRAIL_ARM_BPS / 10000);
        const trailHit = armed && pullbackBps >= trailBps && c < this.#emaFast;
        const macroBreak = this.#barsHeld >= MIN_HOLD_BARS && spreadFastSlow < -deadband * 1.35 && devSlow < -deadband * 1.1;
        if (hardHit || trailHit || macroBreak) {
          if (pnlBps < 0) this.#losses++;
          else this.#losses = 0;
          this.#cooldownUntil = scoredSeq + COOLDOWN_BARS * (pnlBps < 0 ? 2 : 1);
          return this.#makeSliceSell(state, MAX_SLIP_SELL, hardHit, 'fxt');
        }
        if (posFracBps < WEIGHT_FULL_BPS - 300 && c >= this.#emaSlow) {
          return this.#makeSliceBuy(state, WEIGHT_FULL_BPS, 'ful');
        }
        return [];
      }

      if (this.#mode === 'DIP') {
        // Seamless V-bottom handoff: promote DIP -> FULL when macro trend turns bullish
        if (spreadFastSlow > deadband * 0.8 && devSlow > deadband * 0.5 && devTwap > 10 && pnlBps >= 50) {
          this.#mode = 'FULL';
          if (c > this.#peakSinceEntry) this.#peakSinceEntry = c;
          return this.#makeSliceBuy(state, WEIGHT_FULL_BPS, 'hnd');
        }
        // Hard protective stop on dip sleeve
        if (pnlBps <= -DIP_STOP_BPS) {
          this.#losses++;
          this.#cooldownUntil = scoredSeq + COOLDOWN_BARS;
          return this.#makeSliceSell(state, MAX_SLIP_SELL, true, 'dst');
        }
        // Mean-reversion profit taking or rebound trailing lock
        const reverted = devSlow >= DIP_TP_DEV_BPS && pnlBps >= DIP_MIN_TP_BPS;
        const reboundTrail = pnlBps >= DIP_TP_ABS_BPS && pullbackBps >= Math.max(35, 0.75 * vol1h);
        if (reverted || reboundTrail) {
          this.#cooldownUntil = scoredSeq + 20;
          return this.#makeSliceSell(state, 350, false, 'dtp');
        }
        // Geometric dip rungs 2 & 3 on deeper stabilized washouts
        if (scoredSeq < WINDOW_BARS - 60 && paused) {
          if (this.#dipRung < 2 && devSlow <= -dipStep * 1.75 && posFracBps < 6500) {
            this.#dipRung = 2;
            return this.#makeSliceBuy(state, DIP_RUNG2_BPS, 'dp2');
          }
          if (this.#dipRung < 3 && devSlow <= -dipStep * 2.5 && posFracBps < 9500) {
            this.#dipRung = 3;
            return this.#makeSliceBuy(state, DIP_RUNG3_BPS, 'dp3');
          }
        }
        const targetRungBps = this.#dipRung === 3 ? DIP_RUNG3_BPS : this.#dipRung === 2 ? DIP_RUNG2_BPS : DIP_RUNG1_BPS;
        if (posFracBps < targetRungBps - 300 && paused && scoredSeq < WINDOW_BARS - 60) {
          return this.#makeSliceBuy(state, targetRungBps, 'dip');
        }
        return [];
      }

      // Defensive fallback if holding unexpectedly in FLAT mode
      return this.#makeSliceSell(state, MAX_SLIP_SELL, false, 'cln');
    }

    // 6. FLAT: wait for cooldown & avoid late fresh entries
    if (scoredSeq < this.#cooldownUntil || scoredSeq > WINDOW_BARS - 60) {
      return [];
    }

    const penalty = 1 + 0.35 * this.#losses;

    // Sleeve A Entry: High-Conviction Multi-Hour Breakout or V-Reclaim
    const breakoutOk = c >= hi120 * (1 - DONCH_TOL_BPS / 10000) && ret120 > RET120_MIN_BPS * penalty;
    const vReclaim = bounceFromLow >= Math.max(130, 2.3 * vol1h) && ret60 > 55;
    if (
      this.#trendLegs < MAX_TREND_LEGS &&
      spreadFastSlow > deadband * penalty &&
      devSlow > deadband * 0.55 * penalty &&
      devTwap > TWAP_MIN_BPS * penalty &&
      ret60 > RET60_MIN_BPS * penalty &&
      (breakoutOk || vReclaim) &&
      barJump < 16
    ) {
      const orders = this.#makeSliceBuy(state, WEIGHT_PROBE_BPS, 'prb');
      if (orders.length > 0) {
        this.#pendingEntryMode = 'PROBE';
        return orders;
      }
    }

    // Sleeve B Entry: Patient Oversold Dip Ladder (with stabilization gate)
    if (this.#dipLegs < MAX_DIP_LEGS && devSlow <= -dipStep * penalty && paused && barJump < 16) {
      const orders = this.#makeSliceBuy(state, DIP_RUNG1_BPS, 'dp1');
      if (orders.length > 0) {
        this.#pendingEntryMode = 'DIP';
        return orders;
      }
    }

    return [];
  }

  #stepEma(prev: number | null, value: number, span: number): number {
    if (prev === null) return value;
    return prev + (2 / (span + 1)) * (value - prev);
  }

  #windowMax(arr: readonly number[], start: number, end: number, fallback: number): number {
    if (end <= start) return fallback;
    let best = arr[start]!;
    for (let i = start + 1; i < end; i++) {
      const v = arr[i]!;
      if (v > best) best = v;
    }
    return best;
  }

  #windowMin(arr: readonly number[], start: number, end: number, fallback: number): number {
    if (end <= start) return fallback;
    let best = arr[start]!;
    for (let i = start + 1; i < end; i++) {
      const v = arr[i]!;
      if (v < best) best = v;
    }
    return best;
  }

  #nextId(tag: string): string {
    return `q24r-${tag}-${++this.#orderCounter}`;
  }

  #makeSliceBuy(state: BarsState, targetWeightBps: number, tag: string): OrderInput[] {
    const amt = computeSlicedBuy(state, this.#symbol, targetWeightBps, IMPACT_CAP_BPS, MAX_SLICE_BPS);
    if (amt <= 0n) return [];
    return this.#makeDirectBuy(amt, MAX_SLIP_BUY, tag);
  }

  #makeDirectBuy(amount: bigint, maxSlip: number, tag: string): OrderInput[] {
    if (amount <= 0n) return [];
    return [
      {
        side: 'buy',
        client_id: this.#nextId(tag),
        symbol: this.#symbol,
        notional_quote_units: amount,
        max_slippage_bps: maxSlip,
      },
    ];
  }

  #makeSliceSell(state: BarsState, maxSlip: number, urgent: boolean, tag: string): OrderInput[] {
    const qty = computeSlicedSell(state, this.#symbol, IMPACT_CAP_BPS, MAX_SLICE_BPS, urgent);
    if (qty <= 0n) return [];
    return this.#makeDirectSell(qty, maxSlip, tag);
  }

  #makeDirectSell(qty: bigint, maxSlip: number, tag: string): OrderInput[] {
    if (qty <= 0n) return [];
    return [
      {
        side: 'sell',
        client_id: this.#nextId(tag),
        symbol: this.#symbol,
        qty,
        max_slippage_bps: maxSlip,
      },
    ];
  }
}
