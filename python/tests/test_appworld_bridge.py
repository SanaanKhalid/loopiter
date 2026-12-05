"""The AppWorld bridge admits task ids from the run source.

The fixture is synthetic. This test does not import AppWorld or commit task data.
"""

import importlib.util
import unittest
from pathlib import Path

SPLITS = {
    "train": ["train_000"],
    "dev": ["dev_000"],
    "test_normal": ["normal_000"],
    "test_challenge": ["ch0_1"],
}


def load_bridge():
    path = Path(__file__).resolve().parents[2] / "benchmarks" / "appworld" / "bridge.py"
    spec = importlib.util.spec_from_file_location("appworld_bridge_under_test", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("Could not load the AppWorld bridge.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeWorker:
    def __init__(self):
        self.calls = []
        self.closed = False

    def call(self, payload):
        self.calls.append(payload)
        return {
            "task_id": payload["task_id"],
            "instruction": "Do the synthetic task.",
            "supervisor": {},
            "app_descriptions": {},
            "scenario_id": "synthetic",
        }

    def close(self):
        self.closed = True


class BridgeTaskAdmissionTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge.ALLOWED_IDS = {}
        self.bridge.SESSIONS = {}
        self.workers = []

        def load_task_ids(name):
            if name not in SPLITS:
                raise RuntimeError(f"Unknown split {name}.")
            return list(SPLITS[name])

        def modules():
            return object, load_task_ids, object, lambda task_id: "synthetic"

        def worker():
            fake = FakeWorker()
            self.workers.append(fake)
            return fake

        self.bridge.appworld_modules = modules
        self.bridge.SessionWorker = worker

    def test_challenge_id_follows_the_run_source(self):
        with self.assertRaisesRegex(RuntimeError, "train, dev, or test_normal"):
            self.bridge.require_task("ch0_1")
        with self.assertRaisesRegex(RuntimeError, "train, dev, or test_normal"):
            self.bridge.open_world("ch0_1", "loopiter", "official")
        self.assertEqual(self.workers, [])

        self.bridge.require_task("ch0_1", "test_challenge")
        opened = self.bridge.open_world("ch0_1", "loopiter", "test_challenge")
        self.assertEqual(opened["task_id"], "ch0_1")
        self.assertEqual(self.workers[0].calls[0]["op"], "open")
        self.assertEqual(self.workers[0].calls[0]["task_id"], "ch0_1")
        self.assertFalse(self.workers[0].closed)

    def test_official_ids_stay_available(self):
        for task_id in ("train_000", "dev_000", "normal_000"):
            self.bridge.require_task(task_id)
            opened = self.bridge.open_world(task_id, "loopiter")
            self.assertEqual(opened["task_id"], task_id)
        self.assertEqual(len(self.workers), 3)

    def test_challenge_source_refuses_official_ids(self):
        for task_id in ("train_000", "dev_000", "normal_000"):
            with self.assertRaisesRegex(RuntimeError, "test_challenge"):
                self.bridge.require_task(task_id, "test_challenge")
            with self.assertRaisesRegex(RuntimeError, "test_challenge"):
                self.bridge.open_world(task_id, "loopiter", "test_challenge")
        self.assertEqual(self.workers, [])

    def test_official_cache_does_not_hide_challenge_ids(self):
        self.bridge.require_task("train_000")
        self.bridge.require_task("ch0_1", "test_challenge")
        with self.assertRaisesRegex(RuntimeError, "train, dev, or test_normal"):
            self.bridge.require_task("ch0_1", "official")

    def test_solutions_stay_on_official_train(self):
        with self.assertRaisesRegex(RuntimeError, "train tasks only"):
            self.bridge.solution_for("ch0_1")
        with self.assertRaisesRegex(RuntimeError, "train tasks only"):
            self.bridge.require_official_train("dev_000", {"train_000"})


if __name__ == "__main__":
    unittest.main()
