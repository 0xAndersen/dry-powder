# 0159 The LP withdrawal reserve is each market's worst side (AUD-C-4, P3)

Status: accepted. Area: vault-accounts (the change is in `PerpEngineExt.reservedLiquidity`).

## Problem

`reservedLiquidity` held back `|long exposure - short exposure| / (maxOiToNavBps / 10,000)` per market, where a
side's exposure is `min(open interest, margin x maxProfitMultiple)`. Netting assumes the losing side pays as much
as the winning side wins. It does not: a loser pays at most its margin. A move that pays one side its cap
liquidates the other for its margin long before, so a matched book can cost the vault almost a whole side's
exposure (a 100% move at 10x; a 1% move at 1000x), while the netted reserve says zero. LPs could leave ahead of
such a move with the reserve's blessing.

## Options

A. **Worst side per market**: `max(longExp - shortMargin, shortExp - longMargin, 0)`, summed, scaled as before.
   Exactly what one price path can cost; never less than the netted figure (margin <= exposure).
B. **Gross**: `longExp + shortExp`. Over-reserves (both sides cannot win), and lets anyone freeze withdrawals
   cheaply with a hedged pair (the v1 M-02 finding): about 3.3 times the hedger's margin locked at 10x.
C. **Keep netting and justify** with the open-interest cap (`maxOiToNavBps` bounds gross exposure at opens). The cap
   bounds the size of the hole, not who is left in it.
D. **Leverage-weighted netting** (count the loser's payment as the move that pays the winner's cap would cost it).
   Equivalent to A at the limit, more code and parameters to get wrong.

| Criterion | A | B | C | D |
| --- | --- | --- | --- | --- |
| Trader safety | 4 | 3 | 4 | 4 |
| Vault solvency | 5 | 5 | 2 | 5 |
| Fairness | 5 | 3 | 2 | 5 |
| Trust and resilience | 4 | 2 | 3 | 3 |
| Compliance and responsible design | 4 | 3 | 3 | 4 |
| Simplicity | 4 | 5 | 5 | 2 |
| **Total** | **26** | 21 | 19 | 23 |

Chosen: A. Runner-up: D.

## What it costs

- Withdrawals: a typical two-sided book reserves more. The 10x example in `HouseVault.t.sol` (1.5m long, 1.2m short)
  reserves 460k of a 1m vault instead of 100k. Exits beyond free liquidity wait in the queue (0151).
- Griefing: a hedged pair at 10x locks about 1.5 times its margin (45k for M-02's 30k pair), against a loss the vault
  really carries, and pays fees both ways; gross would lock about 3.3 times.
- Gas: the same loop, two subtractions more per market. Engine size: see the hand-back.

Tests: `Valuation.t.sol` `test_reservedLiquidity_isTheWorstSidePerMarket`, `HouseVault.t.sol`
`test_reserve_isTheWorstSide_notTheNettedExposure`, `Regressions.t.sol` M-02 (numbers updated; all fail before).
