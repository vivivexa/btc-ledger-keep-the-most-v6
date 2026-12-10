// BTC Ledger v6 — regime-conditional entries with endgame de-risk and
// a profit ratchet (make.fun bounty, protocol agent-fun/btc-ledger/v1).
//
// The bot trades ETH/SOL/RAY quoted in BTC over one 288-step window
// (15-minute candles). Score = final BTC x (1 - worst equity drawdown),
// so the design is drawdown-first: entries are gated hard, profits are
// banked into cash, trails narrow as gains grow, and the last part of
// the window de-risks instead of reaching for more.
//
// Deterministic: no clock, no randomness, no network, no files —
// stdin lines in, one JSON action line out per candle.

const P = 1000000000000n; // 1 BTC in pBTC
const STEP_MS = 900000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];
type Regime = "up" | "mild_pos" | "mild_neg" | "down";

// ---- strategy constants -------------------------------------------------
const CFG = {
  // equity lock: after eqPeak > 1.05, a 1% give-back locks re-entry 20 steps
  lockArm: 1.05,
  lockTrail: 0.01,
  lockCool: 20,
  // late bank: from step 240, equity >= 1.04 exits and locks the window
  lateStep: 240,
  lateEq: 1.04,
  // guarantee: if nothing traded by step 255, buy 20% of the calmest asset
  guaranteeStep: 255,
  // probe (stage 1) for weak-regime entries
  probeStop: 0.015,
  probeM32Stop: 0.015,
  probeScaleUnreal: 0.015,
  probeScaleM48: 0.015,
  probeScalePct: 40,
  // banked-ride trail cap
  bankTrail: 0.028,
  // v6 lever 1 — profit ratchet: once banked, equity >= 1.025 and
  // step >= 240, the residual trail tightens to 1.2%
  ratchetEq: 1.025,
  ratchetStep: 240,
  ratchetTrail: 0.012,
  // v6 lever 2 — endgame de-risk: from step 250 every trail caps at
  // 2.2% and stage-3/4 scale-up adds stop
  endgameStep: 250,
  endgameTrail: 0.022,
  // v5 lever — equity guard on scale-ups: no stage-3/4 adds at eq >= 1.025
  s3EqMax: 1.025,
  // v5 lever — asset lockout: a full exit at <= -2% bans the asset
  assetBanLoss: 0.02,
  // v5 lever — tierB dispersion: leader must lead 2nd asset by >= 3pts m96
  dispMin: 0.03,
  // entries
  fastGateM16: -0.002,
  entryNear48: 0.01,
  entryDipM16: -0.002,
  basketB48Min: 0.005,
  // late shot
  lsStep: 240,
  lsEq: 0.995,
  lsM48: 0.035,
  lsPct: 88,
  lsS3Unreal: 0.015,
  lsS3Pct: 55,
  lsTpMildNeg: 0.03,
  lsTpFast: 0.02,
  lsTpFastSteps: 3,
};

const GATE96: Record<Regime, number> = { down: 0.045, mild_neg: 0.045, mild_pos: 0.035, up: 0.04 };
const SPREAD: Record<Regime, number> = { down: 0.03, mild_neg: 0.03, mild_pos: 0.02, up: 0.025 };
const ZREQ: Record<Regime, number> = { down: 2.2, mild_neg: 1.8, mild_pos: 0.85, up: 1.2 };
const B2_SECOND: Record<Regime, number> = { down: 0.04, mild_neg: 0.04, mild_pos: 0.035, up: 0.035 };
const BANK_AT: Record<Regime, number> = { down: 0.04, mild_neg: 0.04, mild_pos: 0.05, up: 0.06 };
const BANK_FRAC: Record<Regime, number> = { down: 0.65, mild_neg: 0.65, mild_pos: 0.75, up: 0.85 };
const TRAIL: Record<Regime, number> = { down: 0.08, mild_neg: 0.08, mild_pos: 0.09, up: 0.11 };
const HARD_STOP: Record<Regime, number> = { down: 0.018, mild_neg: 0.018, mild_pos: 0.02, up: 0.025 };

// ---- state ---------------------------------------------------------------
interface Pending { side: "buy" | "sell"; amount: bigint; tDecided: number }

const st = {
  cash: P,
  qty: new Map<Asset, bigint>(),
  latest: new Map<Asset, bigint>(),
  closes: new Map<Asset, number[]>(),
  pending: new Map<Asset, Pending>(),
  entryPx: new Map<Asset, number>(),
  peakPx: new Map<Asset, number>(),
  exitPeak: new Map<Asset, number>(),
  stage: new Map<Asset, number>(),
  banked: new Map<Asset, boolean>(),
  wasHeld: new Map<Asset, boolean>(),
  entryRegime: new Map<Asset, Regime>(),
  entryKind: new Map<Asset, "tierb" | "basket">(),
  entryStep: new Map<Asset, number>(),
  lsEntry: new Map<Asset, number>(),
  lastExitUnreal: new Map<Asset, number>(),
  assetBanUntil: new Map<Asset, number>(),
  step: -1,
  curT: -1,
  trades: 0,
  entries: 0,
  fails: 0,
  eqPeak: 1.0,
  coolUntil: -1,
  lockedUntil: -1,
  guaranteeDone: false,
  guaranteeSellStep: -1,
  basketSecond: "" as string,
  basketPs: false,
};

function val(q: bigint, p: bigint): bigint { return (q * p) / P; }
function fee(x: bigint): bigint { return (x * 9970n) / 10000n; }

function equity(): bigint {
  let e = st.cash;
  for (const a of ASSETS) {
    const q = st.qty.get(a) ?? 0n;
    const px = st.latest.get(a);
    if (q > 0n && px !== undefined) e += val(q, px);
  }
  return e;
}

function mom(xs: number[], n: number): number | null {
  return xs.length > n ? xs[xs.length - 1] / xs[xs.length - 1 - n] - 1 : null;
}

function vol(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  const rets: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  const mean = rets.reduce((s, r) => s + r, 0) / n;
  return Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / n);
}

function basketMom(n: number): number | null {
  let sum = 0;
  for (const a of ASSETS) {
    const xs = st.closes.get(a);
    const m = xs ? mom(xs, n) : null;
    if (m === null) return null;
    sum += m;
  }
  return sum / 3;
}

function bstart(): number {
  let sum = 0, cnt = 0;
  for (const a of ASSETS) {
    const xs = st.closes.get(a);
    if (xs && xs.length >= 2) { sum += xs[xs.length - 1] / xs[0] - 1; cnt++; }
  }
  return cnt ? sum / cnt : 0;
}

function regime(basket = false): Regime {
  const bs = bstart();
  const b48 = basketMom(48) ?? 0;
  const b96 = basketMom(96) ?? 0;
  const upBs = basket ? 0.03 : 0.02;
  if (bs >= upBs && b48 >= 0.01) return "up";
  if (bs <= -0.015 || b96 <= -0.01 || b48 <= -0.02) return "down";
  return bs >= 0.01 ? "mild_pos" : "mild_neg";
}

function fresh(xs: number[], n: number): boolean {
  if (xs.length <= n) return false;
  const last = xs[xs.length - 1];
  for (let i = xs.length - 1 - n; i < xs.length - 1; i++) if (xs[i] > last) return false;
  return true;
}

function argmaxRank(rank: Map<Asset, number>): Asset | null {
  let best: Asset | null = null;
  let bestV = -Infinity;
  for (const a of ASSETS) {
    const v = rank.get(a);
    if (v !== undefined && v > bestV) { bestV = v; best = a; }
  }
  return best;
}

// ---- order helpers (mirror the engine exactly) ---------------------------
type Action = { action: "hold" } | { action: "buy"; pct: number } | { action: "sell"; pct: number };
const HOLD: Action = { action: "hold" };

function buy(a: Asset, t: number, pctIn: number, E: bigint): Action {
  let pct = pctIn;
  if (E > 0n) {
    const cap = Math.floor((100 * Number(st.cash)) / Number(E)) - 1;
    pct = Math.min(pct, Math.max(0, cap));
  }
  if (pct < 20) return HOLD;
  const spend = (E * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const p of st.pending.values()) if (p.side === "buy") waiting += p.amount;
  if (spend <= 0n || spend > st.cash - waiting) return HOLD;
  st.pending.set(a, { side: "buy", amount: spend, tDecided: t });
  return { action: "buy", pct };
}

function sellPct(a: Asset, t: number, pct: number): Action {
  const E = equity();
  const latest = st.latest.get(a);
  if (latest === undefined || latest <= 0n) return HOLD;
  const want = (E * BigInt(pct)) / 100n;
  let q = (want * P) / latest;
  const held = st.qty.get(a) ?? 0n;
  if (q > held) q = held;
  if (q <= 0n) return HOLD;
  st.pending.set(a, { side: "sell", amount: q, tDecided: t });
  return { action: "sell", pct };
}

function sellAll(a: Asset, t: number): Action {
  const q = st.qty.get(a) ?? 0n;
  if (q <= 0n) return HOLD;
  const pk = st.peakPx.get(a);
  if (pk !== undefined) st.exitPeak.set(a, pk);
  const ep = st.entryPx.get(a);
  const xs = st.closes.get(a);
  if (ep !== undefined && xs && xs.length) {
    const u = xs[xs.length - 1] / ep - 1;
    if (u <= -CFG.assetBanLoss) st.assetBanUntil.set(a, st.step + 999);
  }
  return sellPct(a, t, 100);
}

// ---- candle intake: step advance, pending fill, price history ------------
function begin(a: Asset, t: number, open: bigint, close: bigint): number[] {
  if (t !== st.curT) { st.curT = t; st.step++; }
  const p = st.pending.get(a);
  if (p) {
    st.pending.delete(a);
    if (t === p.tDecided + STEP_MS) {
      if (p.side === "buy") {
        const q = (fee(p.amount) * P) / open;
        if (q > 0n) {
          const old = st.qty.get(a) ?? 0n;
          st.cash -= p.amount;
          st.qty.set(a, old + q);
          st.trades++;
          const px = Number(open) / 1e12;
          const ep = st.entryPx.get(a);
          if (old > 0n && ep !== undefined) {
            st.entryPx.set(a, (ep * Number(old) + px * Number(q)) / Number(old + q));
          } else {
            st.entryPx.set(a, px);
            st.peakPx.set(a, px);
          }
        }
      } else {
        const left = (st.qty.get(a) ?? 0n) - p.amount;
        st.cash += fee(val(p.amount, open));
        st.trades++;
        if (left <= 0n) {
          st.qty.set(a, 0n);
          st.entryPx.delete(a);
          st.peakPx.delete(a);
        } else {
          st.qty.set(a, left);
        }
      }
    }
  }
  st.latest.set(a, close);
  let xs = st.closes.get(a);
  if (!xs) { xs = []; st.closes.set(a, xs); }
  xs.push(Number(close) / 1e12);
  if ((st.qty.get(a) ?? 0n) > 0n && xs[xs.length - 1] > (st.peakPx.get(a) ?? 0)) {
    st.peakPx.set(a, xs[xs.length - 1]);
  }
  return xs;
}

// ---- position management ---------------------------------------------------
function manageHeld(a: Asset, t: number, xs: number[], E: bigint, eq: number,
                    m48: number | null, m32: number | null,
                    rank48: Map<Asset, number>, top48: Asset | null): Action {
  const ep = st.entryPx.get(a);
  const unreal = ep !== undefined ? xs[xs.length - 1] / ep - 1 : 0;
  const peak = st.peakPx.get(a) ?? xs[xs.length - 1];
  const stage = st.stage.get(a) ?? 1;
  const ereg = st.entryRegime.get(a);

  if (stage === 1) {
    // probe: cut fast on weakness, scale only on confirmed strength
    if (unreal < -CFG.probeStop || (m32 !== null && m32 < -CFG.probeM32Stop)) {
      st.fails++;
      st.coolUntil = st.step + 6;
      return sellAll(a, t);
    }
    if (unreal >= CFG.probeScaleUnreal && fresh(xs, 24) && st.step < 278
        && m48 !== null && m48 >= CFG.probeScaleM48) {
      st.stage.set(a, 2);
      return buy(a, t, CFG.probeScalePct, E);
    }
    return HOLD;
  }

  // late bank: protect a good window instead of riding into the close
  if (st.step >= CFG.lateStep && eq >= CFG.lateEq) {
    st.lockedUntil = 999;
    return sellAll(a, t);
  }

  // late-shot take-profit in mild_neg: fast pops are taken at +2%
  if (st.lsEntry.has(a) && ereg === "mild_neg") {
    let tp = CFG.lsTpMildNeg;
    if (st.step - (st.entryStep.get(a) ?? st.step) <= CFG.lsTpFastSteps) tp = Math.min(tp, CFG.lsTpFast);
    if (unreal >= tp) {
      st.lsEntry.delete(a);
      st.coolUntil = st.step + 6;
      st.lockedUntil = 999;
      st.banked.set(a, false);
      return sellAll(a, t);
    }
  }

  // bank: sell a regime-sized tranche once, keep a trailing residual
  if (!st.banked.get(a)) {
    let bankAt = ereg ? BANK_AT[ereg] : 0.05;
    const bankFrac = ereg ? BANK_FRAC[ereg] : 0.5;
    if (ereg === "mild_pos" && st.entryKind.get(a) === "tierb") bankAt = 0.03;
    if (ereg === "up" && st.step - (st.entryStep.get(a) ?? st.step) <= 5) bankAt = 0.03;
    if (unreal >= bankAt) {
      st.banked.set(a, true);
      const posFrac = E > 0n ? Number(val(st.qty.get(a) ?? 0n, st.latest.get(a) ?? 0n)) / Number(E) : 0;
      const pct = Math.floor(100 * posFrac * bankFrac);
      return pct >= 20 ? sellPct(a, t, pct) : HOLD;
    }
  }

  // trail: regime width, narrowing with profit; banked residuals ride a
  // 2.8% trail, the v6 ratchet tightens it to 1.2% late in a winning
  // window, and the endgame caps every trail at 2.2% from step 250
  let trail = ereg ? TRAIL[ereg] : 0.09;
  if (unreal > 0.06) trail = Math.max(0.03, trail - 0.6 * (unreal - 0.06));
  if (st.banked.get(a)) {
    trail = Math.min(trail, CFG.bankTrail);
    if (eq >= CFG.ratchetEq && st.step >= CFG.ratchetStep) trail = Math.min(trail, CFG.ratchetTrail);
  }
  if (st.step >= CFG.endgameStep) trail = Math.min(trail, CFG.endgameTrail);

  const hardStop = ereg ? HARD_STOP[ereg] : 0.025;
  const momExit = ereg === "down" || ereg === "mild_neg" ? -0.01 : -0.015;
  const my48 = rank48.get(a);
  const top48v = top48 ? rank48.get(top48) : undefined;
  const trailExit = xs[xs.length - 1] < peak * (1 - trail);
  const hardExit = unreal < -hardStop;
  const momExitHit = m48 !== null && m48 < momExit && st.step < 272;
  const rotate = !trailExit && !hardExit && !momExitHit
    && top48 !== null && top48 !== a && my48 !== undefined && top48v !== undefined
    && top48v > my48 + 0.03 && my48 < 0.01 && st.step < 250;
  const exitNow = trailExit || hardExit || momExitHit || rotate;
  if (exitNow) {
    st.lastExitUnreal.set(a, unreal);
    if (unreal < 0) st.fails++;
    st.coolUntil = st.step + (rotate ? 2 : 6);
    if (ereg === "up" && st.banked.get(a)) st.lockedUntil = 999;
    st.banked.set(a, false);
    return sellAll(a, t);
  }

  // scale-ups: equity-guarded, and closed entirely in the endgame
  const strong = ereg === "mild_pos" || ereg === "up";
  let s3U = strong ? 0.02 : 0.04;
  let s3Pct = strong ? 40 : 25;
  if (strong && st.lsEntry.has(a)) { s3U = CFG.lsS3Unreal; s3Pct = CFG.lsS3Pct; }
  if (stage === 2 && unreal >= s3U && fresh(xs, 24) && st.step < 278
      && eq < CFG.s3EqMax && st.step < CFG.endgameStep) {
    st.stage.set(a, 3);
    return buy(a, t, s3Pct, E);
  }
  if (stage === 3 && strong && unreal >= 0.05 && fresh(xs, 24) && st.step < 278
      && eq < CFG.s3EqMax && st.step < CFG.endgameStep) {
    st.stage.set(a, 4);
    return buy(a, t, 35, E);
  }
  return HOLD;
}

// ---- entries (only while completely flat) ----------------------------------
function tryEnter(a: Asset, t: number, xs: number[], E: bigint, eq: number,
                  m96: number | null, m48: number | null, m16: number | null,
                  rank48: Map<Asset, number>, rank96: Map<Asset, number>,
                  top48: Asset | null, top96: Asset | null, b96: number | null): Action {
  // guarantee: a window with no trades still buys 20% of the calmest asset
  if (st.trades === 0 && !st.guaranteeDone && st.step >= CFG.guaranteeStep) {
    let calm: Asset = "ETH";
    let calmV = Infinity;
    for (const a2 of ASSETS) {
      const v = vol(st.closes.get(a2) ?? [], 16) ?? 9.9;
      if (v < calmV) { calmV = v; calm = a2; }
    }
    if (a === calm) {
      st.guaranteeDone = true;
      st.guaranteeSellStep = st.step + 1;
      st.stage.set(a, 2);
      st.banked.set(a, true);
      return buy(a, t, 20, E);
    }
  }

  if (st.step < st.coolUntil || st.step < st.lockedUntil) return HOLD;
  if (st.step < (st.assetBanUntil.get(a) ?? -1)) return HOLD;

  // second leg of a basket entry
  if (st.basketSecond === a && (st.qty.get(a) ?? 0n) === 0n && !st.pending.has(a)) {
    st.basketSecond = "";
    st.entryKind.set(a, "basket");
    st.entryRegime.set(a, regime(true));
    if (st.basketPs) {
      st.stage.set(a, 1);
      return buy(a, t, 30, E);
    }
    st.stage.set(a, 2);
    return buy(a, t, 35, E);
  }

  if (ASSETS.some((a2) => (st.qty.get(a2) ?? 0n) > 0n)) return HOLD;
  if (st.step >= 278) return HOLD;
  if (m16 !== null && m16 < CFG.fastGateM16) return HOLD;

  let gateMult = st.step >= 260 ? 1.3 : 1.0;
  gateMult *= Math.min(3.0, 1.0 + 0.6 * st.fails);
  const exceptional = m96 !== null && m96 >= 0.08;
  if (st.entries >= 3 && !exceptional) return HOLD;

  const reg = regime();
  const gate96 = GATE96[reg];
  const spread = SPREAD[reg];

  // tier B: established 96-step leader, regime-gated
  if (m96 !== null && a === top96 && m96 >= gate96 * gateMult) {
    let ok = true;
    if (b96 === null || m96 - b96 < spread) ok = false;
    if (ok) {
      const sigma = vol(xs, 96);
      if (sigma === null || sigma <= 0) ok = false;
      else if (m96 / (sigma * Math.sqrt(96)) < ZREQ[reg] * gateMult) ok = false;
    }
    if (ok && xs.length > 48 && xs[xs.length - 1] < Math.max(...xs.slice(-49, -1))) {
      const peak48 = Math.max(...xs.slice(-49, -1));
      if (xs[xs.length - 1] < (1 - CFG.entryNear48) * peak48) ok = false;
      else if (m16 !== null && m16 > 0.002) ok = false;
    }
    if (ok && m16 !== null && m16 > CFG.entryDipM16 && reg !== "up") ok = false;
    const xp = st.exitPeak.get(a);
    if (ok && xp !== undefined && xs[xs.length - 1] < xp && m96 < 0.05) ok = false;
    if (ok && rank96.size === 3) {
      const others = ASSETS.filter((a2) => a2 !== a).map((a2) => rank96.get(a2) ?? -Infinity);
      if (m96 - Math.max(...others) < CFG.dispMin) ok = false;
    }
    if (ok) {
      st.entryKind.set(a, "tierb");
      st.entryRegime.set(a, reg);
      if (reg === "down" || reg === "mild_neg") {
        st.stage.set(a, 1);
        return buy(a, t, 55, E);
      }
      st.stage.set(a, 2);
      return buy(a, t, reg === "up" ? 92 : 88, E);
    }
  }

  // late shot: a fresh late-window leader while flat
  if (st.step >= CFG.lsStep && a === top48 && m48 !== null && eq >= CFG.lsEq
      && m48 >= CFG.lsM48 && fresh(xs, 32)
      && (reg === "up" || reg === "mild_pos" || reg === "mild_neg")
      && bstart() >= -0.002) {
    const sig48 = vol(xs, 48);
    let lsOk = sig48 !== null && sig48 > 0 && m48 / (sig48 * Math.sqrt(48)) >= 1.0;
    if (lsOk && (m16 === null || m16 < 0)) lsOk = false;
    const xp = st.exitPeak.get(a);
    if (lsOk && !(xp !== undefined && xs[xs.length - 1] < xp)) {
      st.entryKind.set(a, "tierb");
      st.entryRegime.set(a, reg);
      st.lsEntry.set(a, st.step);
      st.stage.set(a, 2);
      return buy(a, t, CFG.lsPct, E);
    }
  }

  // basket tier: two leaders trending together, split the position
  const regB = regime(true);
  const b48v = basketMom(48);
  if (b48v === null || b48v < CFG.basketB48Min) return HOLD;
  if (m96 !== null && a === top96 && m96 >= GATE96[regB] * gateMult) {
    const others = ASSETS.filter((a2) => a2 !== a && (rank96.get(a2) ?? -Infinity) >= B2_SECOND[regB]);
    if (others.length && fresh(xs, 48)) {
      const sigma = vol(xs, 96);
      if (sigma === null || sigma <= 0) return HOLD;
      if (m96 / (sigma * Math.sqrt(96)) < ZREQ[regB] * gateMult) return HOLD;
      let second: Asset = others[0];
      for (const a2 of others) if ((rank96.get(a2) ?? -Infinity) > (rank96.get(second) ?? -Infinity)) second = a2;
      st.basketSecond = second;
      st.entryRegime.set(a, regB);
      st.entryKind.set(a, "basket");
      st.basketPs = regB === "down" || regB === "mild_neg";
      if (st.basketPs) {
        st.stage.set(a, 1);
        return buy(a, t, 40, E);
      }
      st.stage.set(a, 2);
      return buy(a, t, 55, E);
    }
  }
  return HOLD;
}

// ---- one candle in, one action out ------------------------------------------
function decide(a: Asset, t: number, open: bigint, close: bigint): Action {
  const xs = begin(a, t, open, close);
  const held = (st.qty.get(a) ?? 0n) > 0n;
  if (held && !st.wasHeld.get(a)) {
    st.entries++;
    st.entryStep.set(a, st.step);
  }
  st.wasHeld.set(a, held);
  const E = equity();
  const eq = Number(E) / 1e12;
  if (eq > st.eqPeak) st.eqPeak = eq;

  if (st.guaranteeSellStep >= 0 && held && st.step >= st.guaranteeSellStep) {
    st.guaranteeSellStep = -1;
    return sellAll(a, t);
  }

  if (st.step >= st.lockedUntil && st.eqPeak > CFG.lockArm && eq < st.eqPeak * (1 - CFG.lockTrail)) {
    st.lockedUntil = st.step + CFG.lockCool;
    st.eqPeak = eq;
    if (held) return sellAll(a, t);
  }
  if (held && st.step < st.lockedUntil) return sellAll(a, t);

  const m96 = mom(xs, 96);
  const m48 = mom(xs, 48);
  const m32 = mom(xs, 32);
  const m16 = mom(xs, 16);
  const rank48 = new Map<Asset, number>();
  const rank96 = new Map<Asset, number>();
  for (const a2 of ASSETS) {
    const xs2 = st.closes.get(a2);
    if (!xs2) continue;
    const r48 = mom(xs2, 48);
    if (r48 !== null) rank48.set(a2, r48);
    const r96 = mom(xs2, 96);
    if (r96 !== null) rank96.set(a2, r96);
  }
  const top48 = argmaxRank(rank48);
  const top96 = argmaxRank(rank96);
  const b96 = basketMom(96);

  if (held) return manageHeld(a, t, xs, E, eq, m48, m32, rank48, top48);
  return tryEnter(a, t, xs, E, eq, m96, m48, m16, rank48, rank96, top48, top96, b96);
}

// ---- stdin/stdout loop --------------------------------------------------------
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const c = JSON.parse(line) as { asset: string; t: number; open: string; close: string };
      const act = decide(c.asset as Asset, c.t, BigInt(c.open), BigInt(c.close));
      process.stdout.write(JSON.stringify(act) + "\n");
    }
    nl = buf.indexOf("\n");
  }
});

