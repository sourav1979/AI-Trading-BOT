-- User decision 2026-11-02: the system, the local models and the AI models are no longer punished. Clear the penalties
-- already stored (multiplier, PUNISHED status, penalty tier and loss streak) so the lot caps they caused (Tier 2/3 = 5 lots,
-- muzzle below 0.6) stop applying. Trade agents are not in regime_state, so their trust is untouched.
UPDATE regime_state
   SET multiplier = 1.0,
       status = 'TRUSTED',
       tier = 0,
       loss_streak = 0,
       recovery_requested_at = NULL,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
