# Arus Balik — Pump.fun Free Paper Replay Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/buatgame343/makefun-pump-replay/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/buatgame343/makefun-pump-replay/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entered in the [make.fun bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) — Pump.fun
6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13), free entry, top 10
paid, ranked by net PnL on a 6-hour replay of pump.fun bonding-curve
data with 10 SOL of paper money. Paper only; no real funds, no wallet
signing in the bot.

A deterministic Node bot (standard library only, no dependencies, no
network, no clock, no randomness) that speaks `agent-fun/replay/v2` on
stdin/stdout: one `hello` line, then `batch` lines each answered with
exactly one `reply` line of `orders` echoing the batch `seq`, then
`done`. The wire is implemented directly in `main.ts` against the kit's
protocol schema.

## Rules it is built for

- Caps from `hello`: at most 5 committed open positions, each buy at
  most 100 bps (1%) of the curve's real SOL reserve — self-capped at
  0.9% for margin — and at most 16 orders per batch.
- Guardrails: a round trip of at least 0.01 SOL on at least 20 distinct
  coins and maximum drawdown of 50% or less; a prize needs net PnL
  above 0 SOL after every fee.

## How it trades

Most launches die, so capital only follows a crowd that is already
broad and still rising without going vertical, or a proven curve that
pulled back and is bouncing:

- **Hard anti-rug gates (never relaxed):** real SOL reserve at least
  8 SOL, creator has not sold, creator did not load up, no single
  buyer over 42% of buy flow, sell flow under 55% of buy flow.
- **Entry:** at least 18 distinct buyers and 5 SOL of buys, price
  1.1–2.6× its first trade, and either confirmed rising momentum
  (≥ +3% over ~240 slots, within 18% of the high) or a pullback bounce
  (12–38% off the high, ≥ +7% off the recent low). One entry per coin,
  never averaging down; a rejected buy may retry after a cooldown.
- **Sizing:** 0.10–0.32 SOL by signal score, capped at 0.9% of the
  curve's real reserve, at most 5 open positions and ~1.8 SOL
  deployed. Buys carry a tight 300 bps slippage limit.
- **Exits, all mechanical:** hard stop at 0.88× cost; take-profit sells
  half at 1.35× and half the rest at 1.85×; a trailing stop (armed at
  +20%, sells 15% below the peak) protects runners; time stops rotate
  dead money; creator dump or a sell burst exits immediately;
  everything is sold into the endgame so round trips complete.
- **Guardrail pacing:** distinct bought coins are tracked against the
  elapsed window fraction; if behind pace, tiny 0.011 SOL probes open
  from 30% into the window on liquid curves and exit quickly.

Official kit dev grade (2026-12-14, process driver): net PnL
+0.025 SOL, 49 fills over 23 coins, 23 round trips, win rate 21.7%,
max drawdown 0.55%, guardrails met. The dev window is one small
sample; this does not transfer as a promise to the hidden final
window.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```
