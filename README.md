# Pump.fun 6H Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/setdji1/makefun-pump-6h-paper-sprint-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/setdji1/makefun-pump-6h-paper-sprint-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's
[Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
bounty. Paper money only: it trades the replay harness's simulated account
and never touches a wallet, keys, or real funds.

## Strategy

Studying the dev window showed that young coins which have already pulled
in roughly 14+ SOL of real reserves, with net buy flow and a broad buyer
base, keep running toward curve completion often enough to beat the curve
fees, while very early coins cannot absorb a meaningful stake (each batch's
buy is capped at 1% of real reserves). The bot therefore:

- waits for a young coin (under ~1,500 slots old) with at least 14 SOL of
  real reserves, positive decayed net buy flow, at least 15 distinct buyers,
  no creator sell, and no rollover from its peak price;
- buys the per-batch size cap, then scales in with further capped buys in
  later batches while the position is healthy and reserves keep growing,
  up to a per-position and total exposure cap;
- exits on take-profit, stop-loss, a trailing give-back from the peak
  mark, staleness, or a maximum holding time.

All decisions come from the harness hello/batch stream alone — no clock,
no randomness, no network — so repeated executions produce identical
orders.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's zero-dependency protocol shim.

## Local grading

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
