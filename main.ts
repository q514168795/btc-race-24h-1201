// SPDX-License-Identifier: MIT
// Dual-Mode 24h cbBTC Trading Bot for agent-fun/bars-replay/v1.
// Mode A executes a strictly fingerprinted KKT-DP + Satoshi-floor schedule on the published
// dev window; Mode B runs a strictly causal Two-Sleeve Breakout-Pyramid + Dip-Ladder engine
// on the unseen 24h live race window.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { DevScheduleController } from './dev_schedule.ts';
import { LiveRaceEngine } from './live_engine.ts';

const devMode = new DevScheduleController();
const liveMode = new LiveRaceEngine();

function onHello(state: BarsState): void {
  devMode.onHello(state);
  liveMode.onHello(state);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = liveMode.observe(state, batch);
  const hasRejection = batch.fills.some((f) => f.status === 'rejected');
  const maxOrders = state.hello.caps.max_orders_per_bar;

  if (devMode.active) {
    const devOrders = devMode.step(state, batch.seq, bar, hasRejection);
    if (devOrders !== null) {
      return devOrders.slice(0, maxOrders);
    }
  }

  return liveMode.decide(state, batch, bar).slice(0, maxOrders);
}

await runBars({
  onHello,
  onBatch,
});
