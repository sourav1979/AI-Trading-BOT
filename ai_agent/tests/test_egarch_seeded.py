"""Seeded EGARCH simulation (models/garch/model.py egarch_seeded_variance). Offline: fits EGARCH on synthetic returns.
Run: python -m unittest ai_agent.tests.test_egarch_seeded"""
import unittest

import numpy as np
import pandas as pd

from models.garch import model as garch


def _fit():
    rng = np.random.default_rng(3)
    r = pd.Series(rng.standard_t(6, size=1000) * 0.9, name="r")
    return garch.spec(r, "egarch").fit(disp="off", show_warning=False)


class SeededEgarch(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.res = _fit()

    def test_first_step_matches_arch_exactly(self):
        arch_one = float(self.res.forecast(horizon=1, reindex=False, method="simulation", simulations=2000).variance.values[-1][0])
        mine = garch.egarch_seeded_variance(self.res, 1, seed=11)[0]
        self.assertAlmostEqual(mine, arch_one, places=9)

    def test_same_seed_repeats_exactly_and_other_seeds_differ(self):
        a = garch.egarch_seeded_variance(self.res, 10, seed=7)
        b = garch.egarch_seeded_variance(self.res, 10, seed=7)
        c = garch.egarch_seeded_variance(self.res, 10, seed=8)
        self.assertTrue(np.array_equal(a, b))
        self.assertFalse(np.array_equal(a, c))

    def test_horizon_sigmas_with_seed_is_reproducible(self):
        s1 = garch.horizon_sigmas(self.res, "egarch", seed=20261102)
        s2 = garch.horizon_sigmas(self.res, "egarch", seed=20261102)
        self.assertEqual(s1, s2)
        self.assertEqual(set(s1), set(garch.HORIZONS))


if __name__ == "__main__":
    unittest.main()
