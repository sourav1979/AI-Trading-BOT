# Coordinator delegation — 31 October 2026

The user delegated routine agent scoring and allowlisted maintenance to the Coordinator. This supersedes the older per-action Telegram approval workflow for agent reviews, fixes, and qualified penalty-tier recovery. Live-trading activation, authentication, order limits, the kill switch and broker risk checks retain their separate controls.

- Agent evidence, scheduled checks, canary results and actual trade outcomes drive scoring. Existing incident penalties are not applied a second time by a review, and a high approval rate alone is not evidence of misconduct.
- Routine reward, punishment, regeneration, upgrade, fix-result and end-of-day improvement messages are recorded in Coordinator audit events instead of separate Telegram messages.
- One consolidated report per IST day is scheduled at or after 16:45 IST. It covers system health, security, predictions, learning, execution, agent scores and maintenance results. A unique day claim prevents duplicate sends. Delivery errors are recorded; uncertain sends are not retried automatically to avoid duplicate messages.
- Allowlisted actions are queued without approval buttons. Oracle reboots require a reported OS reboot requirement, no active live trades, an idle window before 08:00 or after 18:00 IST, a 24-hour cooldown and an Oracle identity check in the VPS probe. The command schedules reboot one minute later so its acknowledgement can be recorded first. The Coordinator cannot run arbitrary shell commands.
- Daily trust snapshots feed the Learning Graph chart. History begins with the migration baseline and is not reconstructed. Scores can change on agent regeneration; they are not prediction-accuracy percentages.

Telegram login codes, live-mode consent and trade notifications are distinct from the daily Coordinator report.
