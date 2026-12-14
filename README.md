# Pump.fun 6H Paper Sprint bot

Entry for the make.fun bounty
[u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2).

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/tiars837/pumpfun-paper-sprint-17-dec/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/tiars837/pumpfun-paper-sprint-17-dec/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the `pumpfun-replay` harness. It buys
brand-new coins only while they are still near their creation price, only with
several distinct buyers already in and no creator sell, sized at the harness
cap (1% of real SOL reserve, at most 0.02 SOL). Exits are mechanical: a 5%
stop loss, a trailing exit armed at +25%, and a time exit for coins that go
nowhere. If round trips fall behind the pace the 20-coin guardrail needs in a
6-hour window, entry rules loosen until it recovers.

Run: `node main.ts` (Node 22.18+, speaks agent-fun/replay/v2 on stdin/stdout).
`vendor/makefun-bot.ts` is the kit SDK, copied whole.
