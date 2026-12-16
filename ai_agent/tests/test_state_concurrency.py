"""The engine and monitor may update the same state file at once."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from ai_agent.config import ROOT


class StateConcurrencyTests(unittest.TestCase):
    def test_two_processes_preserve_each_others_updates(self):
        (ROOT / "scratch").mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="state-test-", dir=ROOT / "scratch") as tmp:
            env = {**os.environ, "ATB_CACHE_DIR": tmp}
            code = "from ai_agent import state; import sys; key=sys.argv[1]; [(state.update(**{key:i})) for i in range(100)]"
            procs = [subprocess.Popen([sys.executable, "-c", code, key], cwd=ROOT, env=env,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) for key in ("engine", "monitor")]
            results = [proc.communicate(timeout=30) for proc in procs]
            for proc, (_, err) in zip(procs, results):
                self.assertEqual(proc.returncode, 0, err.decode(errors="replace"))
            data = json.loads((Path(tmp) / "run" / "engine_state.json").read_text(encoding="utf-8"))
            self.assertEqual(data["engine"], 99)
            self.assertEqual(data["monitor"], 99)


if __name__ == "__main__":
    unittest.main()
