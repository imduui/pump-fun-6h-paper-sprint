# Pump.fun 6h Paper Sprint — dip-buying bot

Competition: Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena
(`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81`) on make.fun.
Paper money only: the bot trades a simulated 10 SOL on a replay of pump.fun
bonding-curve events and is ranked by net PnL after fees.

## Strategy

`main.ts` speaks the `agent-fun/replay/v2` protocol directly (JSON lines on
stdin/stdout, no dependencies) and is fully deterministic: no randomness, no
wall clock, no network — time comes from harness slots and event timestamps.

- **Entry — buy the dip, not the breakout.** A coin qualifies when its price
  has fallen roughly 12–45% over the last few minutes, its curve still holds
  at least ~15 SOL of real reserve, and buyers are still showing up (at least
  8 buys from 5 distinct buyers in the recent window, buy flow at least 65%
  of sell flow). Chasing momentum instead meant paying the top of a burst
  plus ~2.5% round-trip curve fees.
- **Sizing.** The largest order the 1%-of-real-reserve cap allows, up to
  0.6 SOL, at most 5 open positions, each coin entered at most once.
- **Exits.** Take profit at +15%, stop loss at −15%, a trailing exit once a
  position is up 10%, an early bail when sell flow overwhelms buy flow, a
  stale-coin exit, and a hard maximum hold of about half an hour.
- **Guardrail safety net.** If fewer than 24 coins have been round-tripped a
  couple of hours into the window (elapsed time read from event timestamps),
  entry thresholds relax in two steps so the 20-coin minimum bar is met.

On the kit's dev window the bot finished with a positive net PnL, met the
round-trip and drawdown guardrails, and reproduced byte-for-byte across the
grader's two executions.

## License

MIT — see `LICENSE`.
