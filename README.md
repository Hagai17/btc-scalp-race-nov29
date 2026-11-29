# Ballast Rider — a cbBTC scalp-race bot

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Hagai17/btc-scalp-race-nov29/rank.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Hagai17/btc-scalp-race-nov29/reward.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)

A trading bot for the make.fun **BTC scalp race on 1-minute bars**
(`agent-fun/bars-replay/v1`): it trades Coinbase Wrapped BTC (cbBTC) against
USDC, minute by minute, starting from 1,000 USDC of paper money. Orders decided
on one bar fill at the next bar's open, paying a 4 bps fee, 2 bps of modelled
slippage and constant-product price impact against that bar's pool depth.

## Strategy

One-minute cbBTC moves are a few basis points — smaller than the cost of a
round trip — so this bot does not try to scalp noise. It holds a near-full
**core position** and harvests drift:

- **Sliced entry.** The core (97% of equity) is built in buys of at most $250,
  one per few bars. Every bar's pool starts again from its own recorded depth,
  so slicing pays the small-fill impact several times instead of the full-size
  impact once.
- **Activity program.** The race only ranks bots with at least 20 trades on the
  4-hour window, so for the first 250 batches the bot trades a $102 slice into
  strength (price stretched above its 20-bar EMA) or on weakness (stretched
  below it), at most one slice per 10 bars, with a 13-bar failsafe that keeps
  the trade count on pace even in a flat market.
- **Quiet tail.** After batch 250 the slices stand down to a ±22 bps stretch
  and a 20-bar gap, and the core simply rides — on a long window the cost of
  staying eligible stays near zero.

The bot is deterministic: no clock, no environment, no randomness — only the
bars and the account the harness sends it.

## Layout

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — the kit's protocol shim, byte-identical to the
  competition kit's `sdk/makefun-bars.ts`.

## License

MIT — see `LICENSE`.
