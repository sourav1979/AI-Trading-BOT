"""EGARCH(1,1,1) volatility model (Student-t): captures asymmetric volatility (falls raise σ more than rises).
Shares fitting, ranges and walk-forward code with models/garch; multi-step forecasts use simulation (2,000 paths)
because EGARCH has no closed-form multi-step variance. Not a directional model."""
from __future__ import annotations

NAME = "egarch"
KIND = "egarch"
