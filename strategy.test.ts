import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BotState,
  PROTOCOL,
  PUMP_PROGRAM_ID,
  type Batch,
  type Hello,
  type Pubkey,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';
import {
  DEFAULT_CONFIG,
  applyTradeToMicrostructure,
  computeHhi,
  computeMultiBuyFraction,
  createDispersedAscensionStrategy,
  type MintMicrostructure,
} from './strategy.ts';

function makeHello(overrides: Partial<Hello> = {}): Hello {
  return {
    type: 'hello',
    protocol: PROTOCOL,
    seed: '42',
    universe: {
      program: PUMP_PROGRAM_ID,
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 1, residue: 0 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
    ...overrides,
  };
}

function makePubkey(idx: number): Pubkey {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = idx + 1000;
  let suffix = '';
  while (n > 0) {
    suffix = alphabet[n % alphabet.length] + suffix;
    n = Math.floor(n / alphabet.length);
  }
  return ('1'.repeat(32 - suffix.length) + suffix) as Pubkey;
}

function makeCreateEvent(mint: Pubkey, slot: number) {
  return {
    event: 'CreateEvent' as const,
    slot,
    signature: `sig_create_${slot}`,
    block_time: 1_700_000_000 + slot,
    chain_seq: 0,
    name: 'TestToken',
    symbol: 'TST',
    uri: 'https://ipfs.io/ipfs/test',
    mint,
    bonding_curve: makePubkey(9000),
    user: makePubkey(9001),
    creator: makePubkey(9001),
    timestamp: String(1_700_000_000 + slot),
    virtual_token_reserves: '1073000000000000',
    virtual_sol_reserves: '30000000000',
    real_token_reserves: '793100000000000',
    token_total_supply: '1000000000000000',
    token_program: makePubkey(9002),
    is_mayhem_mode: false,
    is_cashback_enabled: false,
    quote_mint: makePubkey(9003),
    virtual_quote_reserves: '30000000000',
    real_quote_reserves: '0',
  };
}

function makeTradeEvent(
  mint: Pubkey,
  slot: number,
  user: Pubkey,
  isBuy: boolean,
  tokenAmount: string,
  rqLamports: string,
  feeBps = '95',
  chainSeq = 1,
): TradeEventRecord {
  const rq = BigInt(rqLamports);
  const vq = (30_000_000_000n + rq).toString();
  return {
    event: 'TradeEvent',
    slot,
    signature: `sig_tr_${slot}_${chainSeq}`,
    block_time: 1_700_000_000 + slot,
    chain_seq: chainSeq,
    mint,
    sol_amount: '500000000',
    token_amount: tokenAmount,
    is_buy: isBuy,
    user,
    timestamp: String(1_700_000_000 + slot),
    virtual_sol_reserves: vq,
    virtual_token_reserves: '500000000000000',
    real_sol_reserves: rqLamports,
    real_token_reserves: '250000000000000',
    fee_recipient: makePubkey(9004),
    fee_basis_points: feeBps,
    fee: '4750000',
    creator: makePubkey(9001),
    creator_fee_basis_points: '30',
    creator_fee: '1500000',
    track_volume: true,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: rqLamports,
    last_update_timestamp: String(1_700_000_000 + slot),
    ix_name: isBuy ? 'buy_exact_quote_in' : 'sell',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: makePubkey(9003),
    quote_amount: '500000000',
    virtual_quote_reserves: vq,
    real_quote_reserves: rqLamports,
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
  };
}

function buildDispersedTrades(
  mint: Pubkey,
  slot: number,
  nHolders: number,
  repeatBuyers: number,
  rqSol: number,
  feeBps = '95',
): TradeEventRecord[] {
  const events: TradeEventRecord[] = [];
  const rqLam = BigInt(Math.round(rqSol * 1e9)).toString();
  let seq = 1;
  for (let i = 0; i < nHolders; i++) {
    const user = makePubkey(100 + i);
    events.push(makeTradeEvent(mint, slot, user, true, '5000000000000', rqLam, feeBps, seq++));
  }
  for (let i = 0; i < repeatBuyers; i++) {
    const user = makePubkey(100 + i);
    events.push(makeTradeEvent(mint, slot, user, true, '1000000000000', rqLam, feeBps, seq++));
  }
  return events;
}

test('incremental O(1) HHI and multi-buy fraction match exact O(N) recomputation', () => {
  const ms: MintMicrostructure = {
    createSlot: 10,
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
  };

  // 80 equal holders, 8 of them buy a second time, 5 partially sell, 2 exit completely.
  for (let i = 0; i < 80; i++) {
    applyTradeToMicrostructure(ms, makePubkey(i), true, '10000000000000', '50000000000', '95');
  }
  for (let i = 0; i < 8; i++) {
    applyTradeToMicrostructure(ms, makePubkey(i), true, '2500000000000', '52000000000', '95');
  }
  for (let i = 10; i < 15; i++) {
    applyTradeToMicrostructure(ms, makePubkey(i), false, '4000000000000', '51000000000', '95');
  }
  applyTradeToMicrostructure(ms, makePubkey(20), false, '10000000000000', '50500000000', '95');
  applyTradeToMicrostructure(ms, makePubkey(21), false, '15000000000000', '50000000000', '95');

  // Recompute directly from holder balances.
  let exactSum = 0;
  let exactSq = 0;
  for (const rec of ms.holders.values()) {
    exactSum += rec.tokensScaled;
    exactSq += rec.tokensScaled * rec.tokensScaled;
  }
  const exactHhi = exactSq / (exactSum * exactSum);

  assert.ok(Math.abs(computeHhi(ms) - exactHhi) < 1e-12);
  assert.equal(ms.uniqueBuyers, 80);
  assert.equal(ms.multiBuyers, 8);
  assert.equal(computeMultiBuyFraction(ms), 0.1);
});

test('rejects 195-bps dynamic fee trap and one-shot burner farms, accepts clean dispersed ascension', () => {
  const mintFeeTrap = makePubkey(1);
  const mintBurner = makePubkey(2);
  const mintOrganic = makePubkey(3);

  const state = new BotState(makeHello());
  const strat = createDispersedAscensionStrategy({ targetQualifyingMints: 0 });
  strat.onHello?.(state);

  const batch: Batch = {
    type: 'batch',
    seq: 0,
    slot: 100,
    events: [
      makeCreateEvent(mintFeeTrap, 100),
      ...buildDispersedTrades(mintFeeTrap, 100, 75, 8, 50, '195'), // elevated 195 bps fee
      makeCreateEvent(mintBurner, 100),
      ...buildDispersedTrades(mintBurner, 100, 75, 1, 50, '95'), // 1/75 = 1.33% repeat buyers (< 5%)
      makeCreateEvent(mintOrganic, 100),
      ...buildDispersedTrades(mintOrganic, 100, 75, 8, 50, '95'), // HHI ~0.0135 <= 0.0175, mBF=10.7% >= 5%
    ],
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
  };

  state.applyBatch(batch);
  const orders = strat.onBatch(state, batch) ?? [];
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].mint, mintOrganic);
  // 98 bps of 50 SOL = 0.49 SOL = 490_000_000 lamports
  assert.equal(orders[0].quote_lamports, '490000000');
});

test('confirmation pyramiding scales winners, entry-anchored stop exits losers, and failed sells retry', () => {
  const mint = makePubkey(7);
  const state = new BotState(makeHello());
  const strat = createDispersedAscensionStrategy({ targetQualifyingMints: 0 });
  strat.onHello?.(state);

  // Batch 0 (slot 100): T1 entry at 50 SOL.
  const b0: Batch = {
    type: 'batch',
    seq: 0,
    slot: 100,
    events: [makeCreateEvent(mint, 100), ...buildDispersedTrades(mint, 100, 75, 8, 50, '95')],
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
  };
  state.applyBatch(b0);
  const o0 = state.toOrders(strat.onBatch(state, b0));
  state.recordOrders(o0);
  assert.equal(o0.length, 1);
  assert.equal(o0[0].side, 'buy');

  // Batch 1 (slot 102): T1 fills at 50 SOL, price advances to 53 SOL (+6% >= +4% step) -> T2 pyramid triggers.
  const b1: Batch = {
    type: 'batch',
    seq: 1,
    slot: 102,
    events: [makeTradeEvent(mint, 102, makePubkey(500), true, '5000000000000', '53000000000', '95', 200)],
    marks: [{
      mint,
      slot: 102,
      virtual_token_reserves: '500000000000000',
      virtual_quote_reserves: '83000000000',
      real_token_reserves: '250000000000000',
      real_quote_reserves: '53000000000',
    }],
    fills: [{
      client_id: o0[0].client_id,
      mint,
      side: 'buy',
      status: 'filled',
      reason: null,
      decided_slot: 100,
      slot: 102,
      quote_lamports: '490000000',
      token_amount: '3000000000000',
      fee_lamports: '6000000',
      tx_fee_lamports: '105000',
      fee_fallback: false,
    }],
    account: {
      cash_lamports: '9509895000',
      positions: [{ mint, token_amount: '3000000000000', cost_lamports: '490000000' }],
    },
  };
  state.applyBatch(b1);
  const o1 = state.toOrders(strat.onBatch(state, b1));
  state.recordOrders(o1);
  assert.equal(o1.length, 1);
  assert.equal(o1[0].side, 'buy');
  assert.equal(o1[0].mint, mint);

  // Batch 2 (slot 105): rq collapses to 36 SOL (-28% below 50 SOL entry base >= 26% stop) -> triggers sell.
  const b2: Batch = {
    type: 'batch',
    seq: 2,
    slot: 105,
    events: [makeTradeEvent(mint, 105, makePubkey(501), false, '5000000000000', '36000000000', '95', 201)],
    marks: [{
      mint,
      slot: 105,
      virtual_token_reserves: '550000000000000',
      virtual_quote_reserves: '66000000000',
      real_token_reserves: '300000000000000',
      real_quote_reserves: '36000000000',
    }],
    fills: [{
      client_id: o1[0].client_id,
      mint,
      side: 'buy',
      status: 'filled',
      reason: null,
      decided_slot: 102,
      slot: 104,
      quote_lamports: '519400000',
      token_amount: '3000000000000',
      fee_lamports: '6400000',
      tx_fee_lamports: '105000',
      fee_fallback: false,
    }],
    account: {
      cash_lamports: '8990390000',
      positions: [{ mint, token_amount: '6000000000000', cost_lamports: '1009400000' }],
    },
  };
  state.applyBatch(b2);
  const o2 = state.toOrders(strat.onBatch(state, b2));
  state.recordOrders(o2);
  assert.equal(o2.length, 1);
  assert.equal(o2[0].side, 'sell');
  assert.equal(o2[0].token_amount, '6000000000000');

  // Batch 3 (slot 107): Sell FAILS due to failed_tx_bps -> strategy MUST immediately retry full sell!
  const b3: Batch = {
    type: 'batch',
    seq: 3,
    slot: 107,
    events: [],
    marks: b2.marks,
    fills: [{
      client_id: o2[0].client_id,
      mint,
      side: 'sell',
      status: 'failed',
      reason: null,
      decided_slot: 105,
      slot: 107,
      quote_lamports: '0',
      token_amount: '0',
      fee_lamports: '0',
      tx_fee_lamports: '105000',
      fee_fallback: false,
    }],
    account: b2.account,
  };
  state.applyBatch(b3);
  const o3 = state.toOrders(strat.onBatch(state, b3));
  assert.equal(o3.length, 1);
  assert.equal(o3[0].side, 'sell');
  assert.equal(o3[0].mint, mint);
  assert.equal(o3[0].token_amount, '6000000000000');
});

test('guardrail pacing executes minimal-drag qualifying round trip and respects determinism', () => {
  const runOnce = () => {
    const mint = makePubkey(42);
    const state = new BotState(makeHello());
    const strat = createDispersedAscensionStrategy();
    strat.onHello?.(state);

    const b0: Batch = {
      type: 'batch',
      seq: 0,
      slot: 200,
      events: [
        makeCreateEvent(mint, 200),
        makeTradeEvent(mint, 200, makePubkey(10), true, '1000000000000', '1200000000', '95', 1),
        makeTradeEvent(mint, 200, makePubkey(11), true, '1000000000000', '1500000000', '95', 2),
        makeTradeEvent(mint, 200, makePubkey(12), true, '1000000000000', '2000000000', '95', 3),
        makeTradeEvent(mint, 200, makePubkey(13), true, '1000000000000', '2500000000', '95', 4),
      ],
      marks: [],
      fills: [],
      account: { cash_lamports: '10000000000', positions: [] },
    };
    state.applyBatch(b0);
    const o0 = state.toOrders(strat.onBatch(state, b0));
    state.recordOrders(o0);

    const b1: Batch = {
      type: 'batch',
      seq: 1,
      slot: 203,
      events: [],
      marks: [{
        mint,
        slot: 203,
        virtual_token_reserves: '950000000000000',
        virtual_quote_reserves: '32500000000',
        real_token_reserves: '670000000000000',
        real_quote_reserves: '2500000000',
      }],
      fills: [{
        client_id: o0[0].client_id,
        mint,
        side: 'buy',
        status: 'filled',
        reason: null,
        decided_slot: 200,
        slot: 202,
        quote_lamports: DEFAULT_CONFIG.guardBuyLamports.toString(),
        token_amount: '300000000000',
        fee_lamports: '135000',
        tx_fee_lamports: '105000',
        fee_fallback: false,
      }],
      account: {
        cash_lamports: '9989095000',
        positions: [{ mint, token_amount: '300000000000', cost_lamports: DEFAULT_CONFIG.guardBuyLamports.toString() }],
      },
    };
    state.applyBatch(b1);
    const o1 = state.toOrders(strat.onBatch(state, b1));
    return JSON.stringify({ o0, o1 });
  };

  const r1 = runOnce();
  const r2 = runOnce();
  assert.equal(r1, r2);
  const parsed = JSON.parse(r1);
  assert.equal(parsed.o0.length, 1);
  assert.equal(parsed.o0[0].quote_lamports, DEFAULT_CONFIG.guardBuyLamports.toString());
  assert.equal(parsed.o1.length, 1);
  assert.equal(parsed.o1[0].side, 'sell');
});

test('portfolio drawdown brake pauses new alpha entries past 35% drawdown', () => {
  const mint = makePubkey(88);
  const state = new BotState(makeHello());
  const strat = createDispersedAscensionStrategy({ targetQualifyingMints: 0 });
  strat.onHello?.(state);

  // Account cash dropped from 10 SOL to 6.0 SOL (40% drawdown > 35% entry pause).
  const batch: Batch = {
    type: 'batch',
    seq: 0,
    slot: 500,
    events: [makeCreateEvent(mint, 500), ...buildDispersedTrades(mint, 500, 80, 10, 50, '95')],
    marks: [],
    fills: [],
    account: { cash_lamports: '6000000000', positions: [] },
  };
  state.applyBatch(batch);
  const orders = strat.onBatch(state, batch) ?? [];
  assert.equal(orders.length, 0);
});
