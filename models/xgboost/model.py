"""XGBoost directional model: calibrated bearish / sideways / bullish probabilities per horizon.
Shallow trees and strong regularisation — the training set is ~1,200 daily rows."""
from __future__ import annotations

import xgboost as xgb

NAME = "xgboost"
PARAMS = dict(n_estimators=250, max_depth=3, learning_rate=0.03, subsample=0.8, colsample_bytree=0.7,
              min_child_weight=5, reg_lambda=2.0, objective="multi:softprob", eval_metric="mlogloss", tree_method="hist")


def make(n_jobs: int):
    return xgb.XGBClassifier(**PARAMS, n_jobs=n_jobs, random_state=7, verbosity=0)
