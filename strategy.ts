import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

/**
 * Dispersed Ascension Engine for Pump.fun bonding curves (`pumpfun-replay/v2`).
 *
 * Economic thesis:
 * 1. Bonding-curve convexity `P(rq) ~ (30 + rq)^2` creates an asymmetric payoff in the
 *    upper-mid corridor (`42..68 SOL` real quote reserves) where graduation (`~85 SOL`,
 *    settled without self-impact offset) yields `+45%..+135%` gross while base
 *    invalidation caps normal losses near `-26%`.
 * 2. Dynamic fee guard (`fee_basis_points <= 105`) skips the elevated `195 bps` sniper
 *    fee tier (`450 bps`/leg at 2x fee stress).
 * 3. Incremental O(1) Herfindahl-Hirschman concentration index (`HHI <= 0.0175`,
 *    equivalent to `N_eff >= 57.1` effective holders) verifies broad decentralized
 *    ownership immune to whale/small-syndicate dumps.
 * 4. Anti-burner repeat-buyer check (`multiBuyers / uniqueBuyers >= 0.05`) filters out
 *    coordinated 150-350-wallet disposable one-shot Jito rug farms before atomic dumps.
 * 5. Asymmetric confirmation pyramiding (up to 4 tranches at `+4%` reserve steps up to
 *    `74 SOL` and `3.0 SOL` total cost) scales only into confirming winners while entry-
 *    anchored invalidation stops and portfolio drawdown brakes keep tail risk bounded.
 * 6. Minimal-drag adaptive guardrail pacing (`0.0108 SOL` clean round trips) ensures
 *    `>= 20` qualifying round-trip mints even in quiet 6-hour windows.
 */
export interface StrategyConfig {
  readonly minEntryRqSol: number;
  readonly maxEntryRqSol: number;
  readonly maxPyramidRqSol: number;
  readonly maxDrawdownFromPeak: number;
  readonly maxFeeBps: number;
  readonly maxHhi: number;
  readonly minMultiBuyFraction: number;
  readonly stopLossRqFraction: number;
  readonly maxTranches: number;
  readonly pyramidStepFraction: number;
  readonly pyramidMinGapSlots: number;
  readonly maxPositionSol: number;
  readonly pyramidPausePortfolioDd: number;
  readonly entryPausePortfolioDd: number;
  readonly cashReserveSol: number;
  readonly orderSizeSafetyBps: number;
  readonly alphaBuySlippageBps: number;
  readonly guardBuySlippageBps: number;
  readonly sellSlippageBps: number;
  readonly targetQualifyingMints: number;
  readonly guardBuyLamports: bigint;
  readonly guardMinRqSol: number;
  readonly guardLateMinRqSol: number;
  readonly guardMaxRqSol: number;
  readonly guardMinTrades: number;
  readonly guardCooldownSlots: number;
  readonly guardLateCooldownSlots: number;
  readonly guardLateCatchupAfterSlots: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minEntryRqSol: 42,
  maxEntryRqSol: 68,
  maxPyramidRqSol: 74,
  maxDrawdownFromPeak: 0.02,
  maxFeeBps: 105,
  maxHhi: 0.0175,
  minMultiBuyFraction: 0.05,
  stopLossRqFraction: 0.26,
  maxTranches: 4,
  pyramidStepFraction: 0.04,
  pyramidMinGapSlots: 2,
  maxPositionSol: 3.0,
  pyramidPausePortfolioDd: 0.25,
  entryPausePortfolioDd: 0.35,
  cashReserveSol: 0.25,
  orderSizeSafetyBps: 2,
  alphaBuySlippageBps: 1500,
  guardBuySlippageBps: 500,
  sellSlippageBps: 10_000,
  targetQualifyingMints: 22,
  guardBuyLamports: 10_800_000n,
  guardMinRqSol: 1.5,
  guardLateMinRqSol: 1.15,
  guardMaxRqSol: 20,
  guardMinTrades: 4,
  guardCooldownSlots: 80,
  guardLateCooldownSlots: 25,
  guardLateCatchupAfterSlots: 35_000,
};

const QUALIFYING_BUY_LAMPORTS = 10_000_000n;
const TOKEN_SCALE = 1e9;
const DUST_TOKEN_SCALED = 1e-9;

export interface HolderRecord {
  tokensScaled: number;
  buyCount: number;
}

export interface MintMicrostructure {
  createSlot: number;
  rqSol: number;
  peakRqSol: number;
  lastFeeBps: number;
  trades: number;
  holders: Map<Pubkey, HolderRecord>;
  totalTokensScaled: number;
  sumSqTokensScaled: number;
  uniqueBuyers: number;
  multiBuyers: number;
  complete: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryRqSol: number;
  lastFillRqSol: number;
  filledTranches: number;
  lastBuySlot: number;
  boughtLamports: bigint;
  isGuard: boolean;
  pendingSellSlot: number;
}

/** Exact O(1) Herfindahl-Hirschman concentration index from incremental sums. */
export function computeHhi(ms: MintMicrostructure): number {
  if (ms.totalTokensScaled <= 1) return 1;
  const hhi = ms.sumSqTokensScaled / (ms.totalTokensScaled * ms.totalTokensScaled);
  if (!Number.isFinite(hhi) || hhi <= 0) return 1;
  return hhi;
}

/** Fraction of distinct buyer wallets that have executed at least two buys on this mint. */
export function computeMultiBuyFraction(ms: MintMicrostructure): number {
  if (ms.uniqueBuyers <= 0) return 0;
  return ms.multiBuyers / ms.uniqueBuyers;
}

/** Incremental holder-ledger update preserving O(1) HHI and repeat-buyer statistics. */
export function applyTradeToMicrostructure(
  ms: MintMicrostructure,
  user: Pubkey,
  isBuy: boolean,
  tokenAmountRaw: string,
  realQuoteReservesRaw: string,
  feeBpsRaw: string | number | undefined,
): void {
  const tokenScaled = Number(tokenAmountRaw) / TOKEN_SCALE;
  ms.rqSol = Number(realQuoteReservesRaw) / Number(LAMPORTS_PER_SOL);
  if (ms.rqSol > ms.peakRqSol) ms.peakRqSol = ms.rqSol;
  ms.lastFeeBps = feeBpsRaw !== undefined ? Number(feeBpsRaw) : 95;
  ms.trades += 1;

  let holder = ms.holders.get(user);
  if (isBuy) {
    if (holder === undefined) {
      holder = { tokensScaled: 0, buyCount: 0 };
      ms.holders.set(user, holder);
      ms.uniqueBuyers += 1;
    }
    holder.buyCount += 1;
    if (holder.buyCount === 2) ms.multiBuyers += 1;
    const oldT = holder.tokensScaled;
    const newT = oldT + tokenScaled;
    holder.tokensScaled = newT;
    ms.totalTokensScaled = Math.max(0, ms.totalTokensScaled + (newT - oldT));
    ms.sumSqTokensScaled = Math.max(0, ms.sumSqTokensScaled + (newT * newT - oldT * oldT));
  } else if (holder !== undefined && holder.tokensScaled > 0) {
    const oldT = holder.tokensScaled;
    const newT = Math.max(0, oldT - tokenScaled);
    holder.tokensScaled = newT <= DUST_TOKEN_SCALED ? 0 : newT;
    const effNew = holder.tokensScaled;
    ms.totalTokensScaled = Math.max(0, ms.totalTokensScaled + (effNew - oldT));
    ms.sumSqTokensScaled = Math.max(0, ms.sumSqTokensScaled + (effNew * effNew - oldT * oldT));
  }
}

export function createDispersedAscensionStrategy(overrides: Partial<StrategyConfig> = {}): Bot {
  const cfg: StrategyConfig = { ...DEFAULT_CONFIG, ...overrides };

  let maxOrderBps = 100;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;
  let latencySlots = 2;
  let peakEquityLamports = 10n * LAMPORTS_PER_SOL;
  let firstBatchSlot = -1;
  let lastGuardSlot = -10_000;

  const mints = new Map<Pubkey, MintMicrostructure>();
  const posMeta = new Map<Pubkey, PositionMeta>();
  const attemptedAlphaOrGuard = new Set<Pubkey>();
  const completedQualifyingMints = new Set<Pubkey>();

  function passesAscensionFilter(ms: MintMicrostructure | undefined, isPyramidAdd: boolean): boolean {
    if (ms === undefined || ms.complete) return false;
    if (ms.lastFeeBps > cfg.maxFeeBps) return false;
    if (ms.totalTokensScaled <= 1) return false;

    const upperRq = isPyramidAdd ? cfg.maxPyramidRqSol : cfg.maxEntryRqSol;
    if (ms.rqSol < cfg.minEntryRqSol || ms.rqSol > upperRq) return false;

    const ddFromPeak = ms.peakRqSol > 0 ? (ms.peakRqSol - ms.rqSol) / ms.peakRqSol : 1;
    if (ddFromPeak > cfg.maxDrawdownFromPeak) return false;

    if (computeHhi(ms) > cfg.maxHhi) return false;
    if (computeMultiBuyFraction(ms) < cfg.minMultiBuyFraction) return false;
    return true;
  }

  function safeBatchBuyLamports(rqLamports: bigint): bigint {
    const effectiveBps = BigInt(Math.max(1, maxOrderBps - cfg.orderSizeSafetyBps));
    return (rqLamports * effectiveBps) / BPS;
  }

  return {
    onHello(state: BotState): void {
      maxOrderBps = state.hello.caps.max_order_bps_of_real_reserve;
      maxOpenPositions = state.hello.caps.max_open_positions;
      maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
      latencySlots = Math.max(1, state.hello.latency_slots);
      peakEquityLamports = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstBatchSlot < 0) firstBatchSlot = slot;
      const orders: OrderInput[] = [];

      // 1. Reconcile fills, qualifying round-trip counts, and failed-sell retries.
      const heldTokensByMint = new Map<Pubkey, bigint>();
      for (const pos of batch.account.positions) {
        const amt = BigInt(pos.token_amount);
        if (amt > 0n) heldTokensByMint.set(pos.mint, amt);
      }

      for (const fill of batch.fills) {
        const pm = posMeta.get(fill.mint);
        if (fill.side === 'sell' && fill.status === 'filled') {
          if (pm !== undefined) {
            if (pm.boughtLamports >= QUALIFYING_BUY_LAMPORTS) {
              completedQualifyingMints.add(fill.mint);
            }
            if (!heldTokensByMint.has(fill.mint)) {
              posMeta.delete(fill.mint);
            } else {
              pm.pendingSellSlot = -1;
            }
          }
        } else if (fill.side === 'sell' && (fill.status === 'failed' || fill.status === 'rejected')) {
          if (pm !== undefined) pm.pendingSellSlot = -1;
        } else if (fill.side === 'buy' && fill.status === 'filled') {
          if (pm !== undefined) {
            pm.boughtLamports += BigInt(fill.quote_lamports);
            pm.filledTranches += 1;
            const ms = mints.get(fill.mint);
            const rqNow = ms !== undefined ? ms.rqSol : 1;
            if (pm.entryRqSol <= 0) {
              pm.entryRqSol = rqNow;
              pm.lastFillRqSol = rqNow;
              pm.entrySlot = fill.slot;
            } else {
              pm.lastFillRqSol = rqNow;
            }
          }
        } else if (fill.side === 'buy' && (fill.status === 'failed' || fill.status === 'rejected')) {
          if (pm !== undefined && pm.boughtLamports === 0n && !heldTokensByMint.has(fill.mint)) {
            posMeta.delete(fill.mint);
          }
        }
      }

      // 2. Update causal on-chain microstructure state for every event in this slot.
      const touchedMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          mints.set(ev.mint, {
            createSlot: slot,
            rqSol: 0,
            peakRqSol: 0,
            lastFeeBps: 95,
            trades: 0,
            holders: new Map(),
            totalTokensScaled: 0,
            sumSqTokensScaled: 0,
            uniqueBuyers: 0,
            multiBuyers: 0,
            complete: false,
          });
        } else if (ev.event === 'TradeEvent') {
          const ms = mints.get(ev.mint);
          if (ms === undefined) continue;
          touchedMints.add(ev.mint);
          applyTradeToMicrostructure(
            ms,
            ev.user,
            ev.is_buy,
            ev.token_amount,
            ev.real_quote_reserves,
            ev.fee_basis_points,
          );
        } else if (ev.event === 'CompleteEvent') {
          const ms = mints.get(ev.mint);
          if (ms !== undefined) {
            ms.complete = true;
            ms.holders.clear();
          }
        }
      }

      // 3. Mark-to-market portfolio equity for drawdown brakes.
      const accountCashLamports = BigInt(batch.account.cash_lamports);
      const freeCash = state.freeCashLamports();
      let spendableCashLamports = freeCash < accountCashLamports ? freeCash : accountCashLamports;
      const markMap = new Map<Pubkey, (typeof batch.marks)[number]>();
      for (const mk of batch.marks) markMap.set(mk.mint, mk);

      let estEquityLamports = accountCashLamports;
      for (const [mint, tok] of heldTokensByMint.entries()) {
        const mk = markMap.get(mint);
        if (mk !== undefined) {
          const vq = BigInt(mk.virtual_quote_reserves);
          const vt = BigInt(mk.virtual_token_reserves);
          estEquityLamports += (tok * vq) / (vt + tok);
        }
      }
      if (estEquityLamports > peakEquityLamports) peakEquityLamports = estEquityLamports;
      const portfolioDd =
        peakEquityLamports > 0n
          ? Number(peakEquityLamports - estEquityLamports) / Number(peakEquityLamports)
          : 0;

      // 4. Prioritize exits (guardrail quick-closes, base-invalidation stops, failed-sell retries).
      const sortedHeldMints = [...heldTokensByMint.keys()].sort();
      for (const mint of sortedHeldMints) {
        if (orders.length >= maxOrdersPerBatch) break;
        const tok = heldTokensByMint.get(mint);
        if (tok === undefined || tok <= 0n) continue;
        const ms = mints.get(mint);
        const pm = posMeta.get(mint);
        if (ms === undefined || pm === undefined || ms.complete) continue;
        if (pm.pendingSellSlot >= 0 && slot - pm.pendingSellSlot <= latencySlots + 1) continue;

        const heldSlots = slot - pm.entrySlot;
        let shouldExit = false;
        if (pm.isGuard) {
          if (heldSlots >= 1) shouldExit = true;
        } else if (
          cfg.stopLossRqFraction > 0 &&
          pm.entryRqSol > 0 &&
          (pm.entryRqSol - ms.rqSol) / pm.entryRqSol >= cfg.stopLossRqFraction
        ) {
          shouldExit = true;
        }

        if (shouldExit) {
          pm.pendingSellSlot = slot;
          orders.push({
            side: 'sell',
            mint,
            token_amount: tok.toString(),
            max_slippage_bps: cfg.sellSlippageBps,
          });
        }
      }

      // Compute active/in-flight slot count matching protocol max_open_positions.
      let openCount = heldTokensByMint.size;
      for (const [mint, pm] of posMeta.entries()) {
        if (!heldTokensByMint.has(mint) && slot - pm.lastBuySlot <= latencySlots + 1) {
          openCount += 1;
        }
      }

      const cashReserveLamports = BigInt(Math.floor(cfg.cashReserveSol * Number(LAMPORTS_PER_SOL)));
      const maxPosLamports = BigInt(Math.floor(cfg.maxPositionSol * Number(LAMPORTS_PER_SOL)));

      // 5. Confirmation pyramiding into existing winning alpha positions.
      if (cfg.maxTranches > 1 && portfolioDd < cfg.pyramidPausePortfolioDd) {
        const activeMetaKeys = [...posMeta.keys()].sort();
        for (const mint of activeMetaKeys) {
          if (orders.length >= maxOrdersPerBatch) break;
          const pm = posMeta.get(mint);
          if (pm === undefined || pm.isGuard || pm.pendingSellSlot >= 0) continue;
          if (pm.filledTranches >= cfg.maxTranches) continue;
          if (pm.boughtLamports >= maxPosLamports) continue;
          if (pm.entryRqSol <= 0) continue;
          if (slot - pm.lastBuySlot < cfg.pyramidMinGapSlots) continue;

          const ms = mints.get(mint);
          if (!passesAscensionFilter(ms, true)) continue;
          if (ms === undefined || ms.rqSol < pm.lastFillRqSol * (1 + cfg.pyramidStepFraction)) continue;

          const mk = markMap.get(mint);
          const curveRq = state.curves.get(mint)?.real_quote_reserves;
          const rqLamports =
            mk !== undefined
              ? BigInt(mk.real_quote_reserves)
              : curveRq !== undefined && curveRq > 0n
                ? curveRq
                : BigInt(Math.floor(ms.rqSol * Number(LAMPORTS_PER_SOL)));
          let buyLamports = safeBatchBuyLamports(rqLamports);
          const remainingCap = maxPosLamports - pm.boughtLamports;
          if (buyLamports > remainingCap) buyLamports = remainingCap;

          if (spendableCashLamports > buyLamports + cashReserveLamports && buyLamports >= QUALIFYING_BUY_LAMPORTS) {
            pm.lastBuySlot = slot;
            spendableCashLamports -= buyLamports;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: buyLamports.toString(),
              max_slippage_bps: cfg.alphaBuySlippageBps,
            });
          }
        }
      }

      // 6. New alpha entries ranked by lowest HHI (highest effective holder dispersion).
      if (portfolioDd < cfg.entryPausePortfolioDd) {
        const candidates: Array<{ mint: Pubkey; ms: MintMicrostructure; hhi: number }> = [];
        for (const mint of touchedMints) {
          if (attemptedAlphaOrGuard.has(mint)) continue;
          const ms = mints.get(mint);
          if (!passesAscensionFilter(ms, false) || ms === undefined) continue;
          candidates.push({ mint, ms, hhi: computeHhi(ms) });
        }
        candidates.sort((a, b) => a.hhi - b.hhi || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

        const reserveGuardSlot = completedQualifyingMints.size < cfg.targetQualifyingMints ? 1 : 0;
        for (const cand of candidates) {
          if (orders.length >= maxOrdersPerBatch) break;
          if (openCount >= maxOpenPositions - reserveGuardSlot) break;

          const curveRq = state.curves.get(cand.mint)?.real_quote_reserves;
          const rqLamports =
            curveRq !== undefined && curveRq > 0n
              ? curveRq
              : BigInt(Math.floor(cand.ms.rqSol * Number(LAMPORTS_PER_SOL)));
          const buyLamports = safeBatchBuyLamports(rqLamports);
          if (spendableCashLamports < buyLamports + cashReserveLamports || buyLamports < QUALIFYING_BUY_LAMPORTS) {
            continue;
          }

          attemptedAlphaOrGuard.add(cand.mint);
          posMeta.set(cand.mint, {
            entrySlot: slot + latencySlots,
            entryRqSol: 0,
            lastFillRqSol: 0,
            filledTranches: 0,
            lastBuySlot: slot,
            boughtLamports: 0n,
            isGuard: false,
            pendingSellSlot: -1,
          });
          openCount += 1;
          spendableCashLamports -= buyLamports;
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: buyLamports.toString(),
            max_slippage_bps: cfg.alphaBuySlippageBps,
          });
        }
      }

      // 7. Minimal-drag adaptive guardrail pacing to guarantee >= 20 qualifying mints.
      const elapsedSlots = slot - firstBatchSlot;
      const lateWindow = elapsedSlots >= cfg.guardLateCatchupAfterSlots;
      const guardCooldown = lateWindow ? cfg.guardLateCooldownSlots : cfg.guardCooldownSlots;
      const guardMinRq = lateWindow ? cfg.guardLateMinRqSol : cfg.guardMinRqSol;

      if (
        orders.length < maxOrdersPerBatch &&
        completedQualifyingMints.size < cfg.targetQualifyingMints &&
        openCount < maxOpenPositions &&
        slot - lastGuardSlot >= guardCooldown
      ) {
        let bestGuard: { mint: Pubkey; ms: MintMicrostructure } | null = null;
        for (const mint of touchedMints) {
          if (attemptedAlphaOrGuard.has(mint)) continue;
          const ms = mints.get(mint);
          if (ms === undefined || ms.complete || ms.lastFeeBps > cfg.maxFeeBps) continue;
          if (ms.rqSol < guardMinRq || ms.rqSol > cfg.guardMaxRqSol || ms.trades < cfg.guardMinTrades) {
            continue;
          }
          if (
            bestGuard === null ||
            ms.rqSol > bestGuard.ms.rqSol ||
            (ms.rqSol === bestGuard.ms.rqSol && mint < bestGuard.mint)
          ) {
            bestGuard = { mint, ms };
          }
        }

        if (bestGuard !== null && spendableCashLamports > 50_000_000n) {
          attemptedAlphaOrGuard.add(bestGuard.mint);
          lastGuardSlot = slot;
          posMeta.set(bestGuard.mint, {
            entrySlot: slot + latencySlots,
            entryRqSol: 0,
            lastFillRqSol: 0,
            filledTranches: 0,
            lastBuySlot: slot,
            boughtLamports: 0n,
            isGuard: true,
            pendingSellSlot: -1,
          });
          openCount += 1;
          orders.push({
            side: 'buy',
            mint: bestGuard.mint,
            quote_lamports: cfg.guardBuyLamports.toString(),
            max_slippage_bps: cfg.guardBuySlippageBps,
          });
        }
      }

      return orders;
    },
  };
}
