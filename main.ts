// flash-snipe: a Six-Hour Pump.fun Paper Trading Sprint entry.
// hello — the grader runs `node /bot/main.ts`; the strategy lives in strategy.ts
// and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
// Each batch of orders is decided from that slot's bonding-curve tape only.
//
// Chosen settings (DEFAULT_PARAMS in strategy.ts) were picked by sweeping 20+
// variants on the kit dev window: entry within 150 slots of launch, price still
// within +18% of launch, >= 3 buys from >= 3 distinct wallets with >= 0.1 SOL
// net inflow, tickets >= 0.0105 SOL so every round trip counts toward the
// 20-coin guardrail; exits at +20% take-profit, -6% stop, 6%/5% trailing stop,
// dump exit and a 60-slot max hold. Dev-window result of the chosen variant:
// net -0.057 SOL over 106 coins (212 fills, 20 wins / 18.9%, max drawdown 0.0066)
// — the least-bad per-trip loss (-0.00054 SOL) among variants clearing ~100
// coins on the 24h dev window, which is the margin the 6h final window needs
// to clear 20 coins. The dev window is adversarial (every measured rule loses
// on it); this bot is built to lose the least there and to catch the coins
// whose pump is still running when it can buy.

import { runBot } from './vendor/makefun-bot.ts';
import { createFlashStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createFlashStrategy(DEFAULT_PARAMS));
