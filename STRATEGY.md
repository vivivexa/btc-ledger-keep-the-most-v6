# BTC Ledger v6 — strategy

Protocol `agent-fun/btc-ledger/v1`: one 288-step window of 15-minute
candles for ETH, SOL and RAY quoted in BTC. Score is final BTC times
(1 − worst equity drawdown), so every design choice below is
drawdown-first: entries are gated hard, profits are banked into cash
early, and the end of the window protects equity instead of reaching
for more.

## Regime classification

The basket (equal-weight ETH/SOL/RAY) is classified from its return
since window start plus 48/96-step basket momentum into four regimes:
`up`, `mild_pos`, `mild_neg`, `down`. Entry gates, sizes, bank
thresholds, trails and stops all switch on the regime recorded at
entry time, because the same 96-step leader means different things in
a rising basket and a falling one.

## Entries (flat only, one position complex at a time)

- **Tier B leader.** The 96-step momentum leader may enter when its
  momentum clears a regime gate scaled by recent failures, beats the
  basket by a regime spread, passes a volatility-scaled z test, sits
  near its 48-step high without an overextended 16-step pop, is
  bought on a 16-step dip (except in `up`, where strength is bought),
  has reclaimed its previous exit peak, and leads the second asset by
  at least 3 momentum points (cross-asset dispersion confirmation).
  Weak regimes (`down`, `mild_neg`) enter as a 55% probe; `mild_pos`
  buys 88%, `up` buys 92%.
- **Basket breadth.** When two leaders trend together and the basket
  48-step momentum is positive, the position splits across both
  (55% + 35%, or 40% + 30% probes in weak regimes).
- **Late shot.** After step 240, a fresh 48-step leader at a 32-step
  high with z ≥ 1 and a non-negative 16-step print may still enter
  at 88% while equity is intact.
- **Guarantee.** If nothing has traded by step 255, buy 20% of the
  calmest asset (lowest 16-step volatility) and sell next step, so a
  quiet window still posts a near-1.0 score instead of exactly 1.0
  with zero trades.

Entries stop after three entries unless momentum is exceptional
(m96 ≥ 8%), gates tighten 30% after step 260 and with each failure,
and an asset whose full exit lost at least 2% is locked out for the
rest of the window.

## Position management

- **Probe (stage 1).** Weak-regime entries cut at −1.5% unrealised
  (or 32-step momentum below −1.5%) and scale to full size only on
  +1.5% unrealised at a fresh 24-step high with 48-step momentum
  confirmation.
- **Banked ride.** At a regime bank threshold (+3% for fast pops and
  mild_pos tier-B entries, +4–6% otherwise) a regime fraction
  (65–85%) is sold into cash once; the residual rides a 2.8% trail.
  Unbanked trails run 8–11% by regime and narrow as unrealised
  profit grows past +6%.
- **Exits.** Trail break, regime hard stop (−1.8% to −2.5%), 48-step
  momentum decay, or rotation into a clearly stronger leader.
  Exiting a banked `up` position locks re-entry for the window.
- **Scale-ups.** Stage-3/4 adds require fresh 24-step highs and are
  equity-guarded: no adds once equity reaches 1.025, so late adds
  cannot drag a banked gain back through fees and drawdown.
- **Equity lock & late bank.** After equity peaks above 1.05, a 1%
  give-back exits and locks re-entry for 20 steps. From step 240,
  equity at or above 1.04 exits and locks the window.

## v6 levers: endgame de-risk and profit ratchet

Two structural additions on top of the v5 design, aimed at the last
hours of the window where a drawdown can no longer be earned back:

- **Endgame de-risk (step ≥ 250).** Every trail caps at 2.2% and
  stage-3/4 scale-up adds stop entirely. Late-window positions are
  managed for capital preservation: a residual that would have ridden
  a 2.8–11% trail into the close now exits on a 2.2% give-back.
- **Profit ratchet (banked, equity ≥ 1.025, step ≥ 240).** Once a
  position has banked and window equity is at least +2.5%, the
  residual trail tightens from 2.8% to 1.2%, converting late
  give-back into locked final BTC and a shallower worst drawdown.

## Validation (paired, fee-aware, vs the v5 entry)

477 disjoint historical 72-hour windows, identical conditions:
P(top-3 proxy) 247/477 (up 21/82, mild 11/143, down 215/252) vs v5
246/477 (20/11/215); down-regime median 0.99744 (equal); drawdown
p95 4.31% vs 4.43%; paired win/lose 22/10. Split-half: H1 130 vs
129, H2 117 vs 117 — the gain is not concentrated in one half.
2,862 overlapping windows: P 1480 vs 1483, drawdown p95 4.17% vs
4.30%, paired win/lose 119/63, mean score higher. Dev window:
1.031481359908 (final BTC 1.040079965110, worst drawdown 0.8267%,
5 trades) vs v5 1.029525773840. Lever plateaus verified: endgame
step 250–260, endgame trail 2.0–2.4%, ratchet equity 1.02–1.03,
ratchet trail 1.0–1.4%, ratchet step 235–245 all pass the same gate.
