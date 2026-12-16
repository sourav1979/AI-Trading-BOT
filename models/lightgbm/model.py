"""LightGBM directional model: an independent learner on the same features, compared against XGBoost.
Agreement between the two is reported, never treated as proof of accuracy."""
from __future__ import annotations

import lightgbm as lgb

NAME = "lightgbm"
PARAMS = dict(n_estimators=300, num_leaves=7, max_depth=3, learning_rate=0.03, subsample=0.8, subsample_freq=1,
              colsample_bytree=0.7, min_child_samples=25, reg_lambda=2.0, objective="multiclass")


def make(n_jobs: int):
    return lgb.LGBMClassifier(**PARAMS, n_jobs=n_jobs, random_state=11, verbose=-1)
