# Pumpfun Momentum Bot

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Humaedi95/pumpfun-momentum-bot/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Humaedi95/pumpfun-momentum-bot/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A disciplined paper-trading bot for pump.fun bonding curves, built for the
[make.fun](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
"Pump.fun Bot Sprint: Make Bot And Win" bounty. It trades paper money on a
replay of recorded chain data — no real funds, no real keys, no network calls.

## Strategy

- **Enter only on proven early momentum.** A fresh curve (seen from its
  `CreateEvent`) whose price has risen 3–60% off creation, is still climbing
  over its last few trades, and shows buy-side dominance (most recent trades
  are buys, buy volume beating sell volume).
- **Small fixed tickets.** 0.02 SOL per entry, capped by the harness limit of
  1% of a mint's real reserves and by free cash. At most 5 open positions,
  never all-in. Each mint is traded once, so the bot spreads across many
  distinct coins.
- **Exit fast.** Take profit at +25%, tight stop loss at −10%, trailing exit
  once up 10% and off its peak, and a ~10-minute max hold.
- **Never chase, never hold a completed curve.**

## Determinism

Every decision comes from replayed chain events only — no clock, no
`Math.random`, no environment. Two runs produce byte-identical action logs.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (see
`vendor/makefun-bot.ts`). Requires Node 22.18+.

## License

MIT © 2026 A HUMAEDI
