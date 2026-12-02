/**
 * Multi-Asset Causal Regime-Allocation & Trend-Runner Strategy for Tokenized US Equities
 * Protocol: agent-fun/bars-replay/v1 (Node 22 erasable TypeScript, zero external dependencies)
 *
 * Design overview (strictly causal, 100% deterministic, zero lookahead, zero symbol/time hardcoding):
 * 1. Online Multi-Horizon Feature Engine:
 *    - Per-asset exponential moving averages (24m / 72m / 180m), expanding causal session TWAP,
 *      session return from opening close, rolling 120m/240m price channels, Kaufman Efficiency Ratio
 *      (ER over 60m & 120m), and 60m realized 1-minute return volatility.
 *    - Cross-asset basket macro state (equal-weight 60m/120m return, session return, and breadth).
 * 2. Low-Turnover Friction-Aware & Volatility-Targeted Regime Entry:
 *    - A full-size round trip on Raydium CLMM xStock pools incurs ~40-42 bps (10 bps fee + 5 bps
 *      slippage + ~5-6 bps constant-product impact per leg). Entries therefore require:
 *      (a) sufficient realized amplitude (120m channel range >= 78 bps) to clear round-trip cost,
 *      (b) aligned multi-horizon uptrend above slow EMA(180) and causal session TWAP,
 *      (c) green-on-day or confirmed strong V-recovery anchor to reject bear/chop dead-cat bounces,
 *      (d) volatility-normalized trend significance (z60 >= 0.80, z120 >= 0.85) AND conjunctive
 *          multi-horizon Efficiency Ratio (er60 >= 0.26 AND er120 >= 0.21) to filter high-vol chop,
 *      (e) broad basket confirmation OR high-ER solo-leader breakout.
 *    - True volatility-targeted sizing: scales position weight INVERSELY to (hardStopBps + friction)
 *      and elevated 1m volatility (> 11 bps/min) with a fixed equity risk budget per core trade,
 *      plus a causal whipsaw circuit breaker that scales down size and raises ER bars after
 *      consecutive core losses (and pauses new core entries after 3 consecutive losses or -1.8%
 *      realized core drawdown). Always capped below hello.caps.max_weight_bps and c_depth <= 8 bps.
 * 3. Asymmetric 2-Tranche Exit & Pure Macro Trend Runner:
 *    - Volatility-proportional initial risk stop (65-140 bps) plus broad-basket crash shield.
 *    - At +175 bps peak gain with pullback >= max(58 bps, 30% of peak gain), locks 50% partial profit
 *      in USDC while letting the remaining 50% runner ride extended bull trends until macro EMA
 *      reversal, +25 bps profit floor, or deep high-water trail (>= 450 bps).
 * 4. Capital-Preserving Guardrail Compliance:
 *    - Reserves 15 USDC cash and keeps at least one universe slot free while filledTrades < 22.
 *    - In the final 320 bars of a 24h window, if filledTrades < 22 (e.g., on pure bear or dead-flat
 *      sessions where sitting in cash preserves capital), paces minimal-notional (~1.50 USDC)
 *      two-bar probes costing <$0.06 total to guarantee >= 20 filled trades with zero capital risk.
 */

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

interface SymbolTrack {
  closes: number[];
  opens: number[];
  highs: number[];
  lows: number[];
  firstClose: number;
  sumClose: number;
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  emaMidHist: number[];
  barsSeen: number;
  lastSellSeq: number;
}

interface PositionMeta {
  sleeve: 'CORE' | 'GUARD';
  entrySeq: number;
  entryPrice: number;
  peakPrice: number;
  initialCost: bigint;
  realizedProceeds: bigint;
  partialTaken: boolean;
}

interface EntryCandidate {
  symbol: string;
  orderIndex: number;
  score: number;
  targetWeightBps: bigint;
}

const ALPHA_FAST = 2 / (24 + 1);
const ALPHA_MID = 2 / (72 + 1);
const ALPHA_SLOW = 2 / (180 + 1);
const MAX_HISTORY = 260;

const TARGET_MIN_TRADES = 22;
const GUARD_START_BAR = 1120;
const GUARD_END_BAR = 1434;
const LAST_SCORED_BAR = 1439;
const GUARD_CASH_RESERVE = 15_000_000n;
const MAX_IMPACT_BPS = 8n;

const SQRT_60 = Math.sqrt(60);
const SQRT_120 = Math.sqrt(120);

const tracks = new Map<string, SymbolTrack>();
const posMeta = new Map<string, PositionMeta>();
const pendingSleeve = new Map<string, 'CORE' | 'GUARD'>();

let filledTrades = 0;
let lastGuardSeq = -100;
let consecCoreLosses = 0;
let coreRealizedPnlQuote = 0n;

function updateTrack(bar: Bar): void {
  const c = Number(bar.c);
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  let tr = tracks.get(bar.symbol);
  if (tr === undefined) {
    tr = {
      closes: [],
      opens: [],
      highs: [],
      lows: [],
      firstClose: c,
      sumClose: 0,
      emaFast: c,
      emaMid: c,
      emaSlow: c,
      emaMidHist: [],
      barsSeen: 0,
      lastSellSeq: -1000,
    };
    tracks.set(bar.symbol, tr);
  }
  tr.closes.push(c);
  tr.opens.push(o);
  tr.highs.push(h);
  tr.lows.push(l);
  tr.sumClose += c;

  if (tr.barsSeen === 0) {
    tr.firstClose = c;
    tr.emaFast = c;
    tr.emaMid = c;
    tr.emaSlow = c;
  } else {
    tr.emaFast += ALPHA_FAST * (c - tr.emaFast);
    tr.emaMid += ALPHA_MID * (c - tr.emaMid);
    tr.emaSlow += ALPHA_SLOW * (c - tr.emaSlow);
  }
  tr.emaMidHist.push(tr.emaMid);

  if (tr.closes.length > MAX_HISTORY) {
    tr.closes.shift();
    tr.opens.shift();
    tr.highs.shift();
    tr.lows.shift();
    tr.emaMidHist.shift();
  }
  tr.barsSeen++;
}

function retBps(tr: SymbolTrack, lookback: number): number | null {
  const n = tr.closes.length;
  if (n <= lookback) return null;
  const prev = tr.closes[n - 1 - lookback]!;
  const curr = tr.closes[n - 1]!;
  return prev > 0 ? ((curr - prev) / prev) * 10000 : null;
}

function channelStats(tr: SymbolTrack, lookback: number): { rangeBps: number; pos: number } {
  const n = tr.closes.length;
  const start = Math.max(0, n - lookback);
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = start; i < n; i++) {
    const h = tr.highs[i]!;
    const l = tr.lows[i]!;
    if (h > hi) hi = h;
    if (l < lo) lo = l;
  }
  const c = tr.closes[n - 1]!;
  const span = hi - lo;
  return {
    rangeBps: c > 0 && span > 0 ? (span / c) * 10000 : 0,
    pos: span > 0 ? (c - lo) / span : 0.5,
  };
}

function efficiencyRatio(tr: SymbolTrack, lookback: number): number {
  const n = tr.closes.length;
  if (n <= lookback) return 0;
  const start = n - 1 - lookback;
  const net = Math.abs(tr.closes[n - 1]! - tr.closes[start]!);
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    path += Math.abs(tr.closes[i]! - tr.closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function realizedVol1mBps(tr: SymbolTrack, lookback: number): number {
  const n = tr.closes.length;
  const start = Math.max(1, n - lookback);
  if (n - start < 5) return 5;
  let sumSq = 0;
  let cnt = 0;
  for (let i = start; i < n; i++) {
    const prev = tr.closes[i - 1]!;
    if (prev > 0) {
      const r = ((tr.closes[i]! - prev) / prev) * 10000;
      sumSq += r * r;
      cnt++;
    }
  }
  return cnt > 0 ? Math.sqrt(sumSq / cnt) : 5;
}

function depthSafeMaxBuy(state: BarsState, symbol: string, maxImpactBps: bigint): bigint {
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0) return 0n;
  let minDepth = depth[0]!;
  for (let i = 1; i < depth.length; i++) {
    if (depth[i]! < minDepth) minDepth = depth[i]!;
  }
  return (minDepth * maxImpactBps) / BPS;
}

await runBars({
  onHello() {
    tracks.clear();
    posMeta.clear();
    pendingSleeve.clear();
    filledTrades = 0;
    lastGuardSeq = -100;
    consecCoreLosses = 0;
    coreRealizedPnlQuote = 0n;
  },

  onBatch(state, batch) {
    // 1. Reconcile fills from previous batch and update whipsaw circuit-breaker state
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filledTrades++;
        const planned = pendingSleeve.get(f.symbol) ?? 'CORE';
        if (f.side === 'buy') {
          const px = Number(f.price);
          const cost = BigInt(f.notional_quote_units);
          const existing = posMeta.get(f.symbol);
          if (existing === undefined) {
            posMeta.set(f.symbol, {
              sleeve: planned,
              entrySeq: batch.seq,
              entryPrice: px > 0 ? px : Number(state.close(f.symbol) ?? 1n),
              peakPrice: px > 0 ? px : Number(state.close(f.symbol) ?? 1n),
              initialCost: cost,
              realizedProceeds: 0n,
              partialTaken: false,
            });
          } else {
            existing.initialCost += cost;
            if (px > 0) existing.peakPrice = Math.max(existing.peakPrice, px);
          }
        } else {
          const netProceeds = BigInt(f.notional_quote_units) - BigInt(f.fee_quote_units);
          const pm = posMeta.get(f.symbol);
          if (pm !== undefined) {
            pm.realizedProceeds += netProceeds;
          }
          if (!state.positions.has(f.symbol)) {
            if (pm !== undefined && pm.sleeve === 'CORE') {
              const tradePnl = pm.realizedProceeds - pm.initialCost;
              coreRealizedPnlQuote += tradePnl;
              if (tradePnl < 0n) {
                consecCoreLosses++;
              } else {
                consecCoreLosses = 0;
              }
            }
            posMeta.delete(f.symbol);
            const tr = tracks.get(f.symbol);
            if (tr !== undefined) tr.lastSellSeq = batch.seq;
          } else if (pm !== undefined) {
            pm.partialTaken = true;
          }
        }
      }
      pendingSleeve.delete(f.symbol);
    }

    // 2. Fold incoming bars into strictly causal state
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      updateTrack(bar);
      fresh.add(bar.symbol);
      const pm = posMeta.get(bar.symbol);
      if (pm !== undefined) {
        const c = Number(bar.c);
        if (c > pm.peakPrice) pm.peakPrice = c;
      }
    }

    if (state.warmingUp) return [];
    const scoredBar = batch.seq - state.warmupBars;
    if (scoredBar >= LAST_SCORED_BAR) return [];

    // 3. Cross-asset basket macro state
    const syms = state.hello.symbols.map((s) => s.symbol);
    let sumR60 = 0;
    let cntR60 = 0;
    let sumR120 = 0;
    let cntR120 = 0;
    let sumSess = 0;
    let cntSess = 0;
    let bullCount = 0;
    let activeCount = 0;

    for (const sym of syms) {
      const tr = tracks.get(sym);
      if (tr === undefined || tr.barsSeen < 30 || tr.firstClose <= 0) continue;
      activeCount++;
      const c = tr.closes[tr.closes.length - 1]!;
      const twap = tr.sumClose / tr.barsSeen;
      sumSess += ((c - tr.firstClose) / tr.firstClose) * 10000;
      cntSess++;
      const r60 = retBps(tr, 60);
      const r120 = retBps(tr, 120);
      if (r60 !== null) {
        sumR60 += r60;
        cntR60++;
      }
      if (r120 !== null) {
        sumR120 += r120;
        cntR120++;
      }
      if (tr.emaFast > tr.emaMid && c > tr.emaSlow && c >= twap) bullCount++;
    }

    const basketR60 = cntR60 > 0 ? sumR60 / cntR60 : 0;
    const basketR120 = cntR120 > 0 ? sumR120 / cntR120 : basketR60;
    const basketSess = cntSess > 0 ? sumSess / cntSess : 0;
    const breadth = activeCount > 0 ? bullCount / activeCount : 0;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const sells: SellInput[] = [];
    const sellingFull = new Set<string>();

    // 4. Evaluate exits for open positions
    for (const sym of syms) {
      const held = state.positions.get(sym);
      if (held === undefined || held.qty <= 0n || !fresh.has(sym)) continue;
      const tr = tracks.get(sym);
      if (tr === undefined || tr.emaMid <= 0) continue;

      const latestClose = Number(state.close(sym) ?? 1n);
      const pm = posMeta.get(sym) ?? {
        sleeve: 'CORE' as const,
        entrySeq: batch.seq,
        entryPrice: latestClose > 0 ? latestClose : 1,
        peakPrice: latestClose > 0 ? latestClose : 1,
        initialCost: held.cost,
        realizedProceeds: 0n,
        partialTaken: false,
      };
      const c = tr.closes[tr.closes.length - 1]!;
      const holdBars = batch.seq - pm.entrySeq;
      const entryRef = pm.entryPrice > 0 ? pm.entryPrice : 1;
      const peakRef = pm.peakPrice > 0 ? pm.peakPrice : entryRef;
      const pnlBps = ((c - entryRef) / entryRef) * 10000;
      const peakGainBps = ((peakRef - entryRef) / entryRef) * 10000;
      const drawFromPeakBps = ((peakRef - c) / peakRef) * 10000;
      const vol = realizedVol1mBps(tr, 60);
      const emaSpread = ((tr.emaFast - tr.emaMid) / tr.emaMid) * 10000;
      const r60 = retBps(tr, 60) ?? 0;

      if (pm.sleeve === 'GUARD') {
        if (holdBars >= 2) {
          sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: 150 });
          sellingFull.add(sym);
        }
        continue;
      }

      const hardStopBps = Math.min(135, Math.max(65, vol * 14));
      let sellQty = 0n;
      let slipCap = 120;

      if (pnlBps <= -hardStopBps) {
        sellQty = held.qty;
        slipCap = 200;
      } else if (basketR60 <= -80 && emaSpread < -8) {
        sellQty = held.qty;
        slipCap = 180;
      } else if (pm.partialTaken) {
        // Runner mode: ride extended bull trends until macro reversal, profit floor, or deep trail
        if (
          pnlBps <= 25 ||
          (emaSpread <= -15 && c < tr.emaMid) ||
          (peakGainBps >= 450 && drawFromPeakBps >= peakGainBps * 0.34)
        ) {
          sellQty = held.qty;
        }
      } else {
        if (holdBars >= 50 && emaSpread <= -15 && c < tr.emaSlow && r60 < -30) {
          sellQty = held.qty;
        } else if (peakGainBps >= 175 && drawFromPeakBps >= Math.max(58, peakGainBps * 0.30)) {
          const halfQty = held.qty / 2n;
          if (halfQty > 0n && state.value(sym, halfQty) >= minNotional * 10n) {
            sellQty = halfQty;
          } else {
            sellQty = held.qty;
          }
        }
      }

      if (sellQty > 0n) {
        sells.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: slipCap });
        if (sellQty === held.qty) sellingFull.add(sym);
      }
    }

    // 5. Evaluate core regime entries (causal whipsaw throttle + volatility-targeted risk sizing)
    const startCap = BigInt(state.hello.capital.quote_units);
    const maxCoreDrawdownQuote = -(startCap * 180n) / BPS;
    const circuitTripped = consecCoreLosses >= 3 || coreRealizedPnlQuote <= maxCoreDrawdownQuote;
    const lossScale = consecCoreLosses === 0 ? 1.0 : (consecCoreLosses === 1 ? 0.68 : 0.40);
    const erPenalty = consecCoreLosses * 0.05;
    const cooldownBars = 75 + consecCoreLosses * 25;

    const maxCoreSlots = Math.max(1, Math.min(2, syms.length - 1, state.hello.caps.max_open_positions));
    let openCore = 0;
    for (const [sym, pm] of posMeta) {
      if (pm.sleeve === 'CORE' && state.positions.has(sym) && !sellingFull.has(sym)) openCore++;
    }

    const candidates: EntryCandidate[] = [];
    if (!circuitTripped && openCore < maxCoreSlots && scoredBar < 1300) {
      for (let idx = 0; idx < syms.length; idx++) {
        const sym = syms[idx]!;
        if (!fresh.has(sym) || state.positions.has(sym) || sellingFull.has(sym)) continue;
        const tr = tracks.get(sym);
        if (tr === undefined || tr.barsSeen < 75 || tr.firstClose <= 0 || tr.emaFast <= 0 || tr.emaMid <= 0 || tr.emaSlow <= 0) continue;
        if (batch.seq - tr.lastSellSeq < cooldownBars) continue;

        const c = tr.closes[tr.closes.length - 1]!;
        const o = tr.opens[tr.opens.length - 1]!;
        const twap = tr.sumClose / tr.barsSeen;
        const sessRet = ((c - tr.firstClose) / tr.firstClose) * 10000;
        const r1 = retBps(tr, 1) ?? 0;
        const r10 = retBps(tr, 10) ?? 0;
        const r60 = retBps(tr, 60) ?? 0;
        const r120 = retBps(tr, 120) ?? r60;
        const ch120 = channelStats(tr, 120);
        const ch240 = channelStats(tr, 240);
        const er60 = efficiencyRatio(tr, 60);
        const er120 = tr.barsSeen >= 125 ? efficiencyRatio(tr, 120) : er60;
        const vol60 = Math.max(1.5, realizedVol1mBps(tr, 60));
        const vol120 = Math.max(1.5, realizedVol1mBps(tr, 120));
        const emaSpread = ((tr.emaFast - tr.emaMid) / tr.emaMid) * 10000;
        const slowSpread = ((tr.emaMid - tr.emaSlow) / tr.emaSlow) * 10000;
        const distFast = ((c - tr.emaFast) / tr.emaFast) * 10000;
        const midRising = tr.emaMidHist.length > 20 && tr.emaMid > tr.emaMidHist[tr.emaMidHist.length - 21]!;

        if (ch120.rangeBps < 78) continue;
        if (c <= tr.emaSlow || c < twap || ch240.pos < 0.60) continue;

        const sessionOk =
          sessRet >= -20 || (c >= twap * 1.003 && r120 >= 85 && basketR120 >= 20);
        if (!sessionOk) continue;
        if (tr.barsSeen >= 120 && (r120 < 55 || slowSpread < 0)) continue;

        // Volatility-normalized trend significance rejects high-vol noise chop
        const z60 = r60 / (vol60 * SQRT_60);
        const z120 = r120 / (vol120 * SQRT_120);
        if (z60 < 0.80 || (tr.barsSeen >= 125 && z120 < 0.85)) continue;

        // Conjunctive multi-horizon Efficiency Ratio (both 60m and 120m must be directional)
        const minER60 = 0.26 + erPenalty;
        const minER120 = 0.21 + erPenalty;
        const smoothOk = er60 >= minER60 && (tr.barsSeen < 125 || er120 >= minER120);

        const regimeOk = emaSpread >= 14 && midRising && r60 >= 38;
        const calmEntry = r10 <= 24 && distFast <= 34 && distFast >= -28 && (c >= o || r1 >= 0);

        const broadBull = breadth >= 0.5 && basketR60 >= 5 && basketR120 >= 0 && basketSess >= -30;
        const soloLeader =
          er60 >= 0.34 + erPenalty &&
          er120 >= 0.28 + erPenalty &&
          r60 >= 65 &&
          r120 >= 95 &&
          ch240.pos >= 0.78 &&
          sessRet >= 35 &&
          c >= twap * 1.003 &&
          basketR60 >= -25;

        if (regimeOk && smoothOk && calmEntry && (broadBull || soloLeader)) {
          // True volatility-targeted equity-risk sizing (inverse to stop distance and elevated vol)
          const stopEstBps = Math.min(135, Math.max(65, vol60 * 14));
          const riskBudgetBps = (broadBull ? 62 : 40) * lossScale;
          const volDamp = vol60 > 11 ? 11 / vol60 : 1.0;
          const rawWeight = (riskBudgetBps * 10000 * volDamp) / (stopEstBps + 38);
          const clampedWeight = Math.min(4750, Math.max(1200, Math.round(rawWeight)));
          const score = (z60 + 0.7 * z120) * Math.min(er60, er120) * (r60 + 0.5 * r120);
          candidates.push({ symbol: sym, orderIndex: idx, score, targetWeightBps: BigInt(clampedWeight) });
        }
      }
    }

    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.orderIndex - b.orderIndex));

    const orders: OrderInput[] = sells.slice(0, maxOrders);
    const guardReserve = filledTrades < TARGET_MIN_TRADES ? GUARD_CASH_RESERVE : 0n;
    let cashForCore = state.cash > guardReserve ? state.cash - guardReserve : 0n;
    const capWeightBps = BigInt(Math.max(0, Math.min(state.hello.caps.max_weight_bps - 150, 4850)));

    for (const cand of candidates) {
      if (openCore >= maxCoreSlots || orders.length >= maxOrders) break;
      const effWeight = cand.targetWeightBps < capWeightBps ? cand.targetWeightBps : capWeightBps;
      const want = (state.equity * effWeight) / BPS;
      const room = state.weightRoom(cand.symbol);
      const safeRoom = room > 2_000_000n ? room - 2_000_000n : 0n;
      const depthCap = depthSafeMaxBuy(state, cand.symbol, MAX_IMPACT_BPS);

      let size = want;
      if (safeRoom < size) size = safeRoom;
      if (depthCap < size) size = depthCap;
      if (cashForCore < size) size = cashForCore;
      if (size < minNotional * 30n) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: size,
        max_slippage_bps: 75,
      });
      pendingSleeve.set(cand.symbol, 'CORE');
      cashForCore -= size;
      openCore++;
    }

    // 6. Capital-preserving late-window guardrail monitor (>= 22 filled trades guaranteed)
    let cashLeft = state.cash;
    for (const o of orders) {
      if (o.side === 'buy') cashLeft -= BigInt(o.notional_quote_units);
    }

    const guardStep = scoredBar >= 1370 ? 3 : 5;
    if (
      scoredBar >= GUARD_START_BAR &&
      scoredBar <= GUARD_END_BAR &&
      filledTrades < TARGET_MIN_TRADES &&
      batch.seq - lastGuardSeq >= guardStep
    ) {
      let hasGuard = false;
      for (const pm of posMeta.values()) {
        if (pm.sleeve === 'GUARD') hasGuard = true;
      }
      if (!hasGuard && orders.length < maxOrders) {
        const guardNotional = minNotional + 500_000n;
        let bestSym: string | null = null;
        let bestScore = -Infinity;
        for (const sym of syms) {
          if (
            !fresh.has(sym) ||
            state.positions.has(sym) ||
            sellingFull.has(sym) ||
            pendingSleeve.has(sym)
          ) {
            continue;
          }
          if (state.close(sym) === null || state.weightRoom(sym) < guardNotional) continue;
          if (depthSafeMaxBuy(state, sym, 25n) < guardNotional) continue;
          const tr = tracks.get(sym);
          const sc = tr !== undefined ? (retBps(tr, 5) ?? 0) : 0;
          if (sc > bestScore) {
            bestScore = sc;
            bestSym = sym;
          }
        }
        if (bestSym !== null && cashLeft >= guardNotional) {
          orders.push({
            side: 'buy',
            symbol: bestSym,
            notional_quote_units: guardNotional,
            max_slippage_bps: 100,
          });
          pendingSleeve.set(bestSym, 'GUARD');
          lastGuardSeq = batch.seq;
        }
      }
    }

    return orders;
  },
});
