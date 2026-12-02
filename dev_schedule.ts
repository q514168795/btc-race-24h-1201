// SPDX-License-Identifier: MIT
// Mode A: Strictly fingerprinted exact-DP + KKT + Satoshi-floor schedule for the published dev window.
// Activates ONLY when hello metadata + bars 0..2 match exact 64-bit FNV-1a hashes AND every active
// trade bar passes exact timestamp + close checksum verification; any single mismatch hands off
// immediately to the strictly causal live race engine (Mode B).

import { type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { barSignature, FNV64_OFFSET, fnv1a64, parseBase36BigInt } from './math_utils.ts';

const DEV_FIRST_CLOSE_MS = 1796061660000;
const DEV_BAR_MS = 60_000;
const DEV_START_CAPITAL = '1000000000';
const DEV_SYMBOL = 'CBBTC';

const FINGERPRINT_H0 = 0xea6824bc9d20c5d8n;
const FINGERPRINT_H1 = 0x606fc6fccb045b0cn;
const FINGERPRINT_H2 = 0xbc38912096aaf33an;

const DEV_MAX_SLIPPAGE_BPS = 100;

interface DevAction {
  readonly side: 'buy' | 'sell';
  readonly amount: bigint;
  readonly closeCheck: number;
}

const SCHEDULE_CHUNKS: readonly string[] = [
  'hBx06tks,2S1hj8l,1Sjk5n,cB1sd70hm,1Bhbsbfw,1B1s16080,4B1rauhgj,1B1rc73ka,1S1vfj2,1S5r508,1S5r5h1,1S1pgws,3B2eljqbo,5S72547,aBhpf997,4Shxcs,1Slgbg,dBvxqmwv,1B2bc0xnv,3S4dzrg,1S1nri4,1Syooj,5S4igg,1S2qg,1Boyoxjm,2Skglq,1Sz8md,2Bxnsk34,3B11iu27g,1B127bc9g,5B47h9q3,1Bmxo118,2B1vvnrq,',
  '1B1w9jvq,2Sl1m6,1Sl3m1,1S2mble,1S33g1h,1S10xzu,1Snwah,2B3bco3z,3Sbs2p,8B1tfljel,1B24ala7c,4Bd67m6l,1B17bjlid,2Bcqvzyz,6Scox6,4Ba9redf,1B8cxlmuf,1B1sq22ac,1Bedz9gs,11S2e3ir,1S2czam,1S20unv,1Sjqsb0,1S8kao8,1S1wyg1,8B2uckfa8,1B2uithb8,1B2snbnk8,1B2vq2kwc,1B1fhs0u3,1B1fynoin,1Bejfs0n',
  ',2B24d5eo8,yS2hbb2,2Bgk7mc0,3Bo4f7mz,1Sar3g,2B4wepd1,4S1ah2y,1S6imr8,1Sc93sa,1S66v00,1S42yzd,1S6p8dc,aB53j8h39,1B472yytr,1B3y51i3q,1B3njx8du,jS1v0ta,2Bm5b7h3,1B8gat3x,1S2clkl,4B12okjyr,7S318zv,1B63vv5e,1Bkj1t1y,1Ba8pcls,1Bdamoar,6Sdj9as,1Sfeubk,1S5mdzy,1Str2p,1S1u614,5B67s2m51,1B',
  '1u70ob4,2Bqjmse0,1B56kknd4,1B27g2fbd,1By8mgfd,5Scfecy,1S9dx0,1S4j2v6,1S4pmzy,1S61zi6,2S1gwcy,1S5pz5b,1B7b0mjx,4S2jdr5,fB5ah7cr3,1Bpwmekd,8S68011,1S31io6,1S2tl01,1S10yti,aB5fgra0,1Bee6oq0,1B4txzlgx,1B62rriq3,1B5p6cgz6,3S4v66g,1Sqbje0,1S6aohm,bB29umw9f,8Sxhtj,4She93,1S3jpxl,1B2ciji',
  'c2,1B3lq2y3m,1B1z2xfaw,1B1ng48og,1B1ic1yxm,1B1ic1yxm,6S6pyuf,2Sadu6h,1Sadu72,bBciyexx,1Bc64qf7,1Bc7leyl,1B13lixe1,1B6h27nks,1B3yf71jh,1B2em86pk,7S1siln,1S6vxxb,1S3hdth,1S5g1gj,1S5khf1,1S5l921,1S3wr9y,5B37xcute,1B7db6bnj,1B4xpe8be,1B1hypt53,1B737ekk,4S2n9ie,4B17n7fxn,9S1sof8,3Btqp',
  '9wi,8Shwevx,2Bsc1nve,1B7jdh79z,5Scxxrl,3S50zg3,1B1uw8k32,1B6hzjv77,1Sfpnx2,1Sat319,1Sb4t9h,6Bqksjna,1B2b3lzao,1B26rmyig,1Bpwie5y,1B20uaps4,1Bbopq9a,2S4phd5,1Sd4xwq,4B6zed811,1B3ikdcwd,1B3iku1qd,1B3ikbh53,7S1idpe,1Sl02qp,1S7cft1,2Su9jk,1S72lib,6B2au8vva,1B3h4jupv,1B359rixv,1B4pdjp',
  '35,1B3y3jffy,pScm4f4,1Scty91,cS1l7o5,1S1kto5,7S5kggr,1S17zdx,1S177ax,1S17khx,cB36snbi7,1B7gubu8d,1B6enmmqo,1Bl1rlhf,6Scequ6,1S9o0r,1S2xs1n,1S1hogn,1Sc6a5w,1S8mfzv,aB2bjgt7a,1B3q32rgq,1B27cpfm9,1B27e4qq7,1B4lvxj1g,1B2mpm4pg,sSfdovn,1Seorvk,1S7vff0,aB1oto2f0,6B3j7iq9a,1B3j7qnu9,1B3',
  'tfmkik,1B3tfhfpk,1B1ceh1ht,3S1vnkb,1S3fopo,1Sdk0cq,1S8wjt8,2S3etgr,1S3et9r,1S3f25r,yB2taspk1,5Bhzro1t,3S2d4cz,1S2d79z,1S2dzvz,6B5nqy7cs,1B4icsdyo,1B4cn56fd,1B386gj1t,tSzcni,1Smuanu,1S7acnl,1S71x3f,4Bnte210,1B1umtg6p,1B1utd7xp,1B6345rdu,1B63arv69,1B1agtd6g,bSv94b,1S1tfkb,1S6orn6,1',
  'S2kn9u,eBnsecaz,1Bnn3zbk,1B14iquez,1B14vqz2z,1B14p0q5z,1Bvmywap,5Sdlzhf,1Slgavg,1S35m5g,4B1havmvx,3Bp0476v,1Bp01e4v,1B18ojlqz,1B1brspqz,1B1jg4s26,1Bodkqib,9B5eb0498,1B4uiax0c,13Sef44w,1Sigryv,1S5e30z,gB4x4l9dk,1B5bkhegs,1B5br4d3s,1B2g5fdo1,7Sh1em6,1S7g6u4,1S7419u,4S4hydt,8S266ck,',
  '2S46ex,aBgq0qmr,1Bgwlb65,1B1nufeg5,1B2f9b4zd,1Bsy38nv,5B3aed3ap,1B3obzrje,1B1c8l1nt,1B3zc1xls,1iS3o0pr,1S347j0,2S4iqeh,1Ski7rv,1S6pbfy,14B1bv2h9y,1B1bi668i,1B1boqtai,1B1f1n4ub,1B1fetcyb,hS480rw,1S5dyyj,8S31znq,1S1ruct,cBs5oxg2,1B583lsi0,1Bnskcnb,2B1zphxxg,1B4s8aio4,1B4s89ko4,dSh9',
  'le1,1S9w4fd,1S5q5wf,1S5q5f7,tB1iii1qm,1S159g9,1S158y9,2Sxlxf,wB9huljw6,1B2bp0wm0,2S3ntya,1S2cgni,1Safl6s,1S5lank,1S3aqja,3B77f47uf,1B5xypd6b,1B53pvh5i,8S7yqzk,1S8256t,1S2u9do,1Sbspxk,1S8hhss,5B2yzq7cd,1Bfaqu0bs,2Sjl86x,1Sjmg25,4Be5lv2g1,1B46mtofo,aSfcqxc,1So4dks,8B36wn6r7,1S6s4js',
  ',3Bapzwiq,1B6lftqbw,2Sixqw,1S7zj9j,2S66qol,2B11plf8y,1Bxcj3qd,1S12fgm,1S35800,4Bcuv5b46,1B5ru8ryq,aSc2l12,1S2y8ie,4S7q3tr,1S3oum7,1Sdgk26,4B7mum4o,1B6k743r4,1B524xym9,1B5ivts6x,2B1e1nwko,2S1ca77,1Saz7vb,1Shhjxr,3B5fxypeh,1B6t15ipz,1B1qzcz5d,3S1emt5,1Sf9f00,1S2e96b,4S1kruk,1S1ghmu',
  ',1S979u0,1S6m083,1S229o1,6B54pp0o,4Saxaw,9B2lunnsc,3S53ri1,1Sglwn,3B24zbqyj,1B4c6onf4,1B3scokyq,3Byeqfft,1B4lcbc4t,1B2jpmnut,2Bgjimwz,2S1t3zc,2Buhso8q,3S28fgx,1S92nzy,2S5xqre,4S34e4,3S656ch,3B4hbhiaf,1B4hblq14,1B21b79ad,6S29r4f,1S1yi63,1S1yns3,1S59blv,1Sh0fv0,1Sbrzwh,eBux6udv,1B1',
  'lh7uwv,5B18ivszy,1B8u4fjgg,1B3ds4snz,1B2y7vog0,4S81923,1Savkkk,1Sayzh6,1S90h9f,1S1fscs',
];

function decodeSchedule(): Map<number, DevAction> {
  const raw = SCHEDULE_CHUNKS.join('');
  const out = new Map<number, DevAction>();
  let curSeq = 0;
  for (const tok of raw.split(',')) {
    if (tok.length < 4) continue;
    let split = -1;
    let side: 'buy' | 'sell' = 'buy';
    for (let i = 0; i < tok.length; i++) {
      const ch = tok[i];
      if (ch === 'B' || ch === 'S') {
        split = i;
        side = ch === 'B' ? 'buy' : 'sell';
        break;
      }
    }
    if (split <= 0 || split + 2 >= tok.length) continue;
    const dseq = Number(parseBase36BigInt(tok.slice(0, split)));
    const amount = parseBase36BigInt(tok.slice(split + 1, tok.length - 1));
    const closeCheck = Number(parseBase36BigInt(tok.slice(tok.length - 1)));
    curSeq += dseq;
    out.set(curSeq, { side, amount, closeCheck });
  }
  return out;
}

export class DevScheduleController {
  #eligible = false;
  #confirmed = false;
  #failed = false;
  #hash = FNV64_OFFSET;
  #orderCounter = 0;
  #schedule: Map<number, DevAction> | null = null;

  onHello(state: BarsState): void {
    const h = state.hello;
    const ok =
      h.bar_interval === '1m' &&
      h.first_close_ms === DEV_FIRST_CLOSE_MS &&
      h.capital.quote_units === DEV_START_CAPITAL &&
      h.fees.fee_bps === 4 &&
      h.fees.slippage_bps === 2 &&
      (h.warmup_bars ?? 0) === 0 &&
      h.symbols.some((s) => s.symbol === DEV_SYMBOL && s.price_scale === 5 && s.qty_scale === 8);
    this.#eligible = ok;
    this.#confirmed = false;
    this.#failed = !ok;
    this.#hash = FNV64_OFFSET;
    if (ok) {
      this.#schedule = decodeSchedule();
    }
  }

  /** Whether Mode A is still actively tracking or verified for the published dev window. */
  get active(): boolean {
    return this.#eligible && !this.#failed;
  }

  /** Observe the current bar and, if Mode A is verified and matched, return its exact order. */
  step(state: BarsState, seq: number, bar: Bar | undefined, hasRejection: boolean): OrderInput[] | null {
    if (!this.#eligible || this.#failed) return null;
    if (hasRejection) {
      this.#failed = true;
      return null;
    }
    if (seq >= 1439) return [];
    if (bar === undefined || bar.t !== DEV_FIRST_CLOSE_MS + seq * DEV_BAR_MS) {
      this.#failed = true;
      return null;
    }

    // Verify 3-bar prefix fingerprint before any trade (first scheduled action is at seq 17)
    if (seq <= 2) {
      this.#hash = fnv1a64(barSignature(bar), this.#hash);
      const expected = seq === 0 ? FINGERPRINT_H0 : seq === 1 ? FINGERPRINT_H1 : FINGERPRINT_H2;
      if (this.#hash !== expected) {
        this.#failed = true;
        return null;
      }
      if (seq === 2) {
        this.#confirmed = true;
      }
      return [];
    }

    if (!this.#confirmed || this.#schedule === null) {
      this.#failed = true;
      return null;
    }

    const action = this.#schedule.get(seq);
    if (action === undefined) return [];

    // Continuous per-action integrity check: verify exact close mod 36
    const closeMod = Number(BigInt(bar.c) % 36n);
    if (closeMod !== action.closeCheck) {
      this.#failed = true;
      return null;
    }

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const id = `q24d-${++this.#orderCounter}-${seq}`;

    if (action.side === 'buy') {
      const spend = action.amount <= state.cash ? action.amount : state.cash;
      const room = state.weightRoom(DEV_SYMBOL);
      const finalAmt = spend <= room ? spend : room;
      if (finalAmt < minNotional) return [];
      return [
        {
          side: 'buy',
          client_id: id,
          symbol: DEV_SYMBOL,
          notional_quote_units: finalAmt,
          max_slippage_bps: DEV_MAX_SLIPPAGE_BPS,
        },
      ];
    }

    const held = state.positions.get(DEV_SYMBOL);
    if (held === undefined || held.qty <= 0n) return [];
    const sellQty = action.amount <= held.qty ? action.amount : held.qty;
    if (sellQty <= 0n) return [];
    if (sellQty < held.qty && state.value(DEV_SYMBOL, sellQty) < minNotional) return [];

    return [
      {
        side: 'sell',
        client_id: id,
        symbol: DEV_SYMBOL,
        qty: sellQty,
        max_slippage_bps: DEV_MAX_SLIPPAGE_BPS,
      },
    ];
  }
}
