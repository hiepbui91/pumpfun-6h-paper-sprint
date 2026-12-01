# flash-snipe — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/hiepbui91/pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/hiepbui91/pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for make.fun's [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) ($2 in USDC). It trades pump.fun memecoins on a replay of fresh chain data, ranked by net PnL over a 6-hour final window.

## Strategy: flash-snipe

A fresh coin's pump usually plays out within the first few dozen slots after its
CreateEvent, and by the time a 30-slot momentum window confirms a rise, the top is
already in. So this bot buys **before** the run, while the price is still hugging
launch — and only when the very first trades already show genuine dispersed buying:

- **Entry** (all must hold on the deciding batch): age ≤ 150 slots since launch;
  price within +18% of launch (never chase a coin that already ran, never catch one
  already fading); ≥ 3 buys from ≥ 3 distinct wallets with ≥ 0.1 SOL net inflow;
  real SOL reserves ≥ 0.5 SOL; the 1%-of-reserve size cap allows ≥ 0.0105 SOL.
- **Size**: small tickets (target 0.10 SOL, the reserve cap usually binds first),
  max 5 open positions, max 0.5 SOL exposure. Every ticket is ≥ 0.0105 SOL so every
  round trip counts toward the 20-coin guardrail (≥ 0.01 SOL).
- **Exits** (first trigger wins, whole position): +20% take-profit, −6% hard stop,
  trailing stop (arms at +6%, trails 5%), dump exit on sharply negative net flow,
  60-slot max hold. One entry per coin, no re-entry.

Fees set the floor (~1.25% curve fee each way plus 0.000105 SOL tx fees per order),
so the +20%/−6% pair clears break-even with room to spare.

## Dev-window backtest (kit data, 24h)

Chosen variant, measured with the kit's local replay engine over 20+ swept variants:

| net PnL | fills | coins | trips | wins | max drawdown |
|--------:|------:|------:|------:|-----:|-------------:|
| −0.057 SOL | 212 | 106 | 106 | 20 (18.9%) | 0.0066 |

The dev window is adversarial — every measured rule loses on it, because the pump
happens inside the first slot and a bot's first possible fill lands 2 slots later.
This bot is built to lose the least there (best per-trip loss, −0.00054 SOL, among
variants clearing ~100 coins on 24h) and to catch the coins whose pump is still
running when it can buy. 106 coins on 24h is the margin the 6h final window needs
to clear the 20-coin guardrail.

## Run

The grader runs `node /bot/main.ts` (Node 22+). No dependencies, no install.

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

To grade locally against the kit (from the unpacked kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Layout

- `main.ts` — entrypoint: wires the strategy into the SDK shim.
- `strategy.ts` — the flash-snipe strategy (all trading logic, written from scratch).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `.makefun/owner.json` — claim file naming the payout wallet.

## License

MIT
