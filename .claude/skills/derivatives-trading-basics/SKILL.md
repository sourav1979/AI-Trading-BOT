---
name: derivatives-trading-basics
description: Use when working on index or stock derivatives logic in the trading bot (futures, options, spreads, premiums, expiry, lot sizes, freeze quantity). Gives the domain rules the code must respect. Not investment advice.
---

# Derivatives trading basics (for this bot)

Scope: intraday index and stock derivatives on NSE, placed only through the VPS broker gateway. Trading rules are fixed in `AI_TRADING_AGENTS.md` section 3. This skill explains the domain so code and reviews are correct. It does not add trades or change limits.

## Concepts the code must handle
- **Lot size and freeze quantity:** order size is always a whole number of lots. Freeze quantity comes from exchange config, never a constant.
- **Expiry:** weekly and monthly expiries differ. Pick the expiry from config. Do not roll a position to a new expiry without a new ticket.
- **Premium:** an option's live premium moves with spot, time and volatility. The breakeven rule uses live ATM premium x 1.15 (see `gap-and-exhaustion-check`).
- **Spreads:** a SELL spread has a short leg and a hedge leg. Fill the hedge first, confirm it, then sell. If the short leg fails, unwind the hedge.
- **Square-off:** all intraday positions close by 15:15 IST by default, including paper trades.
- **Stop-loss:** every ticket must carry one. Reject tickets without it.

## Checks for any derivatives change
1. Are lot size, freeze quantity and expiry read from config, not hard-coded?
2. Does a spread place the hedge before the short leg?
3. Does the 15:15 (or configured) square-off still apply to the new path?
4. Is the premium used for breakeven the live one, not a stale value?

## Do not
- Give personal investment or trading advice (the bot's rules are the only decision source).
- Add overnight or carry-forward positions.
- Store broker sessions or keys in code or `.env`.
