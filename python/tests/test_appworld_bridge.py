"""The AppWorld bridge admits task ids from the run source.

The fixture is synthetic. This test does not import AppWorld or commit task data.
"""

import base64
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
import warnings
from pathlib import Path
from urllib.parse import quote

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


class Tracker:
    def __init__(self, success=True):
        self.success = success
        self.pass_count = 2
        self.fail_count = 1
        self.num_tests = 3
        self.difficulty = 1


class TrackerWithChecks(Tracker):
    def __init__(self):
        super().__init__(success=False)
        self.passes = [{"requirement": "inbox was updated", "label": "no_op_fail"}]
        self.failures = [
            {
                "requirement": "answer matches",
                "trace": "HEAD" + ("z" * 20_000) + "TAIL",
                "label": "no_op_fail",
            }
        ]


class FakeWorld:
    def __init__(self, evaluate_error=None, close_error=None, success=True):
        self.evaluate_error = evaluate_error
        self.close_error = close_error
        self.success = success
        self.closed = False

    def evaluate(self):
        if self.evaluate_error is not None:
            raise self.evaluate_error
        return Tracker(self.success)

    def close(self):
        self.closed = True
        if self.close_error is not None:
            raise self.close_error


class BridgeBaseDbAndCloseTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge.worker_state.clear()

    def test_copy_base_dbs_lands_in_the_task_output(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "data" / "base_dbs"
            source.mkdir(parents=True)
            (source / "api_docs.db").write_bytes(b"template")
            (source / "model_hashes.json").write_text("{}", encoding="utf-8")
            (source / "notes").mkdir()
            previous = os.environ.get("APPWORLD_ROOT")
            os.environ["APPWORLD_ROOT"] = root
            pointed = []
            self.bridge.use_task_base_dbs = pointed.append
            try:
                dest = self.bridge.copy_base_dbs("task_1", "loopiter-run-baseline")
            finally:
                if previous is None:
                    os.environ.pop("APPWORLD_ROOT", None)
                else:
                    os.environ["APPWORLD_ROOT"] = previous
            expected = os.path.realpath(
                Path(root)
                / "experiments"
                / "outputs"
                / "loopiter-run-baseline"
                / "base_db_copies"
                / "task_1"
                / "base_dbs"
            )
            self.assertEqual(os.path.realpath(dest), expected)
            self.assertEqual((Path(dest) / "api_docs.db").read_bytes(), b"template")
            self.assertEqual((Path(dest) / "model_hashes.json").read_text(encoding="utf-8"), "{}")
            self.assertFalse((Path(dest) / "notes").exists())
            self.assertEqual((source / "api_docs.db").read_bytes(), b"template")
            self.assertEqual(pointed, [dest])

    def test_base_path_redirect_leaves_other_lookups_alone(self):
        module = types.ModuleType("appworld.apps.lib.models.db")
        calls = []

        def original(*args, **kwargs):
            storage = kwargs.get("storage_type", args[0] if args else None)
            kind = kwargs.get("type", args[1] if len(args) > 1 else None)
            task_id = kwargs.get("task_id", args[2] if len(args) > 2 else None)
            calls.append((storage, kind, task_id))
            return f"original:{kind}"

        module.get_db_home_path = original
        cleared = []
        module.get_direct_cached_sqlite3_connection = types.SimpleNamespace(
            cache_clear=lambda: cleared.append(True)
        )
        parents = {
            "appworld": types.ModuleType("appworld"),
            "appworld.apps": types.ModuleType("appworld.apps"),
            "appworld.apps.lib": types.ModuleType("appworld.apps.lib"),
            "appworld.apps.lib.models": types.ModuleType("appworld.apps.lib.models"),
            "appworld.apps.lib.models.db": module,
        }
        saved = {name: sys.modules.get(name) for name in parents}
        sys.modules.update(parents)
        try:
            self.bridge.use_task_base_dbs("/tmp/task-copy")
            home = sys.modules["appworld.apps.lib.models.db"].get_db_home_path
            self.assertEqual(home("disk", "base"), "/tmp/task-copy")
            self.assertEqual(home(storage_type="disk", type="base"), "/tmp/task-copy")
            self.assertEqual(home("disk", "base", None, "exp", True), "original:base")
            self.assertEqual(home("disk", "task_input", "task_1"), "original:task_input")
            self.assertEqual(
                calls,
                [("disk", "base", None), ("disk", "task_input", "task_1")],
            )
            self.assertEqual(cleared, [True])
            self.bridge.use_task_base_dbs("/tmp/other-task")
            self.assertEqual(home("disk", "base"), "/tmp/other-task")
            self.assertEqual(cleared, [True, True])
        finally:
            for name, previous in saved.items():
                if previous is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = previous

    def test_close_keeps_the_score_when_close_fails(self):
        world = FakeWorld(close_error=PermissionError(1, "Operation not permitted"))
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_close()
        self.assertTrue(world.closed)
        self.assertTrue(result["success"])
        self.assertEqual(result["pass_count"], 2)
        self.assertEqual(result["fail_count"], 1)
        self.assertIn("Operation not permitted", result["close_warning"])
        self.assertNotIn("checks", result)
        self.assertNotIn("world", self.bridge.worker_state)

    def test_close_returns_requirement_checks(self):
        world = FakeWorld()
        world.evaluate = lambda: TrackerWithChecks()
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_close()
        self.assertTrue(world.closed)
        checks = result["checks"]
        self.assertEqual(checks[0]["requirement"], "inbox was updated")
        self.assertTrue(checks[0]["passed"])
        self.assertEqual(checks[0]["message"], "")
        self.assertEqual(checks[0]["label"], "no_op_fail")
        failed = checks[1]
        self.assertEqual(failed["requirement"], "answer matches")
        self.assertFalse(failed["passed"])
        self.assertEqual(failed["label"], "no_op_fail")
        self.assertTrue(failed["message"].startswith("HEAD"))
        self.assertTrue(failed["message"].endswith("TAIL"))
        self.assertLessEqual(len(failed["message"]), self.bridge.CHECK_TEXT_LIMIT)
        self.assertNotIn("z" * 20_000, failed["message"])
        self.assertIn("[...omitted...]", failed["message"])

    def test_head_tail_with_an_empty_tail_stays_within_the_limit(self):
        marker = "\n[...omitted...]\n"
        limit = len(marker) + 1
        text = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        fitted = self.bridge.head_tail(text, limit)
        self.assertLessEqual(len(fitted), limit)
        self.assertTrue(fitted.startswith("A"))
        self.assertNotIn(text, fitted)
        self.assertIn("[...omitted...]", fitted)
        self.assertNotIn("Z", fitted)

    def test_check_labels_are_capped(self):
        world = FakeWorld()
        tracker = Tracker()
        tracker.passes = [{"requirement": "inbox was updated", "label": "L" + ("q" * 20_000)}]
        tracker.failures = []
        world.evaluate = lambda: tracker
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_close()
        label = result["checks"][0]["label"]
        self.assertLessEqual(len(label), self.bridge.CHECK_TEXT_LIMIT)
        self.assertTrue(label.startswith("L"))
        self.assertNotIn("q" * 20_000, label)

    def test_close_keeps_a_failed_score_when_close_fails(self):
        world = FakeWorld(close_error=PermissionError(1, "Operation not permitted"), success=False)
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_close()
        self.assertTrue(world.closed)
        self.assertFalse(result["success"])
        self.assertEqual(result["pass_count"], 2)
        self.assertEqual(result["fail_count"], 1)
        self.assertIn("Operation not permitted", result["close_warning"])

    def test_task_copy_paths_stay_in_the_output_directory(self):
        with tempfile.TemporaryDirectory() as root:
            previous = os.environ.get("APPWORLD_ROOT")
            os.environ["APPWORLD_ROOT"] = root
            try:
                dest = self.bridge.task_base_copy_dir("task_1", "loopiter-run-baseline")
                output_dir = os.path.realpath(
                    os.path.join(root, "experiments", "outputs", "loopiter-run-baseline")
                )
                self.assertTrue(os.path.realpath(dest).startswith(output_dir + os.sep))
                self.assertTrue(dest.endswith(os.path.join("base_db_copies", "task_1", "base_dbs")))
                for task_id in ("/tmp/outside", "a/b", "a\\b", "..", "../x", "foo/../../etc"):
                    with self.assertRaisesRegex(RuntimeError, "per-task copy"):
                        self.bridge.task_base_copy_dir(task_id, "loopiter-run-baseline")
            finally:
                if previous is None:
                    os.environ.pop("APPWORLD_ROOT", None)
                else:
                    os.environ["APPWORLD_ROOT"] = previous

    def test_base_copy_is_removed_after_close(self):
        cases = (
            {},
            {"close_error": PermissionError(1, "Operation not permitted")},
            {"evaluate_error": RuntimeError("evaluation failed")},
        )
        for kwargs in cases:
            with self.subTest(**kwargs):
                self.bridge.worker_state.clear()
                with tempfile.TemporaryDirectory() as root:
                    source = Path(root) / "data" / "base_dbs"
                    source.mkdir(parents=True)
                    (source / "api_docs.db").write_bytes(b"template")
                    previous = os.environ.get("APPWORLD_ROOT")
                    os.environ["APPWORLD_ROOT"] = root
                    self.bridge.use_task_base_dbs = lambda _dest: None
                    try:
                        dest = self.bridge.copy_base_dbs("task_1", "loopiter-run-baseline")
                        self.assertTrue(os.path.isdir(dest))
                        self.bridge.worker_state["world"] = FakeWorld(**kwargs)
                        if kwargs.get("evaluate_error") is not None:
                            with self.assertRaisesRegex(RuntimeError, "evaluation failed"):
                                self.bridge.worker_close()
                        else:
                            self.bridge.worker_close()
                        self.assertFalse(os.path.exists(dest))
                    finally:
                        if previous is None:
                            os.environ.pop("APPWORLD_ROOT", None)
                        else:
                            os.environ["APPWORLD_ROOT"] = previous

    def test_database_lookup_falls_back_when_model_lib_is_missing(self):
        db = types.ModuleType("appworld.apps.lib.models.db")
        db.get_db_home_path = lambda *args, **kwargs: "fallback"
        parents = {
            "appworld": types.ModuleType("appworld"),
            "appworld.apps": types.ModuleType("appworld.apps"),
            "appworld.apps.model_lib": None,
            "appworld.apps.lib": types.ModuleType("appworld.apps.lib"),
            "appworld.apps.lib.models": types.ModuleType("appworld.apps.lib.models"),
            "appworld.apps.lib.models.db": db,
        }
        saved = {name: sys.modules.get(name) for name in parents}
        sys.modules.update(parents)
        try:
            self.bridge.use_task_base_dbs("/tmp/fallback-copy")
            self.assertEqual(db.get_db_home_path("disk", "base"), "/tmp/fallback-copy")
        finally:
            for name, previous in saved.items():
                if previous is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = previous

    def test_database_lookup_prefers_model_lib(self):
        model_lib = types.ModuleType("appworld.apps.model_lib")
        model_lib.get_db_home_path = lambda *args, **kwargs: "model-lib"
        decoy = types.ModuleType("appworld.apps.lib.models.db")
        decoy.get_db_home_path = lambda *args, **kwargs: "decoy"
        parents = {
            "appworld": types.ModuleType("appworld"),
            "appworld.apps": types.ModuleType("appworld.apps"),
            "appworld.apps.model_lib": model_lib,
            "appworld.apps.lib": types.ModuleType("appworld.apps.lib"),
            "appworld.apps.lib.models": types.ModuleType("appworld.apps.lib.models"),
            "appworld.apps.lib.models.db": decoy,
        }
        saved = {name: sys.modules.get(name) for name in parents}
        sys.modules.update(parents)
        try:
            self.bridge.use_task_base_dbs("/tmp/task-copy")
            self.assertEqual(model_lib.get_db_home_path("disk", "base"), "/tmp/task-copy")
            self.assertEqual(decoy.get_db_home_path("disk", "base"), "decoy")
        finally:
            for name, previous in saved.items():
                if previous is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = previous

    def test_copy_survives_a_task_directory_wipe(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "data" / "base_dbs"
            source.mkdir(parents=True)
            (source / "api_docs.db").write_bytes(b"template")
            previous = os.environ.get("APPWORLD_ROOT")
            os.environ["APPWORLD_ROOT"] = root
            self.bridge.use_task_base_dbs = lambda _dest: None
            try:
                dest = Path(self.bridge.copy_base_dbs("task_1", "loopiter-run-baseline"))
                task_dir = (
                    Path(root)
                    / "experiments"
                    / "outputs"
                    / "loopiter-run-baseline"
                    / "tasks"
                    / "task_1"
                )
                task_dir.mkdir(parents=True)
                (task_dir / "base_dbs").mkdir()
                (task_dir / "base_dbs" / "api_docs.db").write_bytes(b"wiped")
                shutil.rmtree(task_dir)
                self.assertEqual((dest / "api_docs.db").read_bytes(), b"template")
                self.assertFalse(task_dir.exists())
            finally:
                if previous is None:
                    os.environ.pop("APPWORLD_ROOT", None)
                else:
                    os.environ["APPWORLD_ROOT"] = previous

    def test_close_keeps_the_score_when_terminate_is_denied(self):
        class Proc:
            def __init__(self):
                self.stdin = self
                self.closed = False
                self.waits = 0
                self.returncode = None

            def close(self):
                self.closed = True

            def poll(self):
                return self.returncode

            def wait(self, timeout=None):
                self.waits += 1
                if self.waits == 1:
                    raise subprocess.TimeoutExpired("worker", timeout or 1)
                self.returncode = 0
                return 0

            def terminate(self):
                raise PermissionError(1, "Operation not permitted")

            def kill(self):
                raise PermissionError(1, "Operation not permitted")

        worker = self.bridge.SessionWorker.__new__(self.bridge.SessionWorker)
        worker._proc = Proc()
        worker.call = lambda _payload: {
            "success": True,
            "pass_count": 2,
            "fail_count": 0,
            "num_tests": 2,
            "difficulty": 1,
        }
        self.bridge.SESSIONS.clear()
        self.bridge.SESSIONS["s"] = worker
        result = self.bridge.close_world("s")
        self.assertTrue(worker._proc.closed)
        self.assertTrue(result["success"])
        self.assertEqual(result["pass_count"], 2)
        self.assertIn("Operation not permitted", result["close_warning"])
        self.assertNotIn("s", self.bridge.SESSIONS)

    def test_evaluate_failure_stays_an_error(self):
        world = FakeWorld(
            evaluate_error=RuntimeError("evaluation failed"), close_error=PermissionError("close")
        )
        self.bridge.worker_state["world"] = world
        with self.assertRaisesRegex(RuntimeError, "evaluation failed"):
            self.bridge.worker_close()
        self.assertTrue(world.closed)
        self.assertNotIn("world", self.bridge.worker_state)


class BridgeCredentialRedactionTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge.worker_state.clear()

    def test_task_credentials_come_from_supervisor_data(self):
        password = "synthetic-app-password-9f3a"
        venmo = "synthetic-venmo-pass-22"

        class Row:
            def __init__(self, value):
                self.account_name = "spotify"
                self.password = value
                self.first_name = "Ada"

        class Model:
            def __init__(self, rows):
                self._rows = rows

            def all(self):
                return list(self._rows)

        class SupervisorModels:
            AccountPassword = Model([Row(password)])

        class Models:
            supervisor = SupervisorModels()

            def app_names(self):
                return ["supervisor"]

        class Ground:
            private_data = {"note": "Ada", "access_token": "synthetic-token-91"}

        class Task:
            supervisor = {
                "first_name": "Ada",
                "email": "ada@example.com",
                "account_passwords": [{"account_name": "venmo", "password": venmo}],
            }
            ground_truth = Ground()

        class World:
            task = Task()
            models = Models()

        found = self.bridge.task_credentials(World())
        self.assertIn(password, found)
        self.assertIn(venmo, found)
        self.assertIn("synthetic-token-91", found)
        self.assertNotIn("Ada", found)
        self.assertNotIn("ada@example.com", found)
        self.assertNotIn("spotify", found)

        class PlainTask:
            supervisor = {"password": "ada", "first_name": "Ada"}
            ground_truth = None

        class PlainWorld:
            task = PlainTask()
            models = None

        self.assertEqual(self.bridge.task_credentials(PlainWorld()), [])

        class LettersTask:
            supervisor = {"password": "welcome"}
            ground_truth = None

        class LettersWorld:
            task = LettersTask()
            models = None

        self.assertIn("welcome", self.bridge.task_credentials(LettersWorld()))

        class NestedTask:
            supervisor = {
                "access_token": ["synthetic-token-91ab"],
                "password": {"current": "synthetic-nested-pass-7k"},
            }
            ground_truth = None

        class NestedWorld:
            task = NestedTask()
            models = None

        nested = self.bridge.task_credentials(NestedWorld())
        self.assertIn("synthetic-token-91ab", nested)
        self.assertIn("synthetic-nested-pass-7k", nested)

    def test_a_nested_password_under_a_secret_named_key_is_collected(self):
        class Task:
            supervisor = {
                "access_token": ["synthetic-token-91ab"],
                "password": {"value": "synthetic-nested-pass-7k"},
                "note": "Ada Lovelace",
            }
            ground_truth = None

        class World:
            task = Task()
            models = None

        found = self.bridge.task_credentials(World())
        self.assertIn("synthetic-token-91ab", found)
        self.assertIn("synthetic-nested-pass-7k", found)
        self.assertNotIn("Ada Lovelace", found)

    def test_secret_walk_matches_the_container_depth_limit(self):
        leaf = "synthetic-depth-pass-77"
        past = "synthetic-depth-pass-88"

        def nested(levels, value):
            node = value
            for _ in range(levels):
                node = {"k": node}
            return {"password": node}

        class Task:
            def __init__(self, supervisor):
                self.supervisor = supervisor
                self.ground_truth = None

        class World:
            def __init__(self, supervisor):
                self.task = Task(supervisor)
                self.models = None

        self.assertIn(leaf, self.bridge.task_credentials(World(nested(6, leaf))))
        self.assertNotIn(past, self.bridge.task_credentials(World(nested(7, past))))

    def test_close_failure_error_reply_redacts_a_credential_that_appears_at_close(self):
        late = "synthetic-late-pass-22"

        class Task:
            def __init__(self):
                self.supervisor = {"first_name": "Ada"}
                self.ground_truth = None

        class World:
            def __init__(self):
                self.task = Task()
                self.models = None
                self.closed = False

            def evaluate(self):
                self.task.supervisor["access_token"] = late
                raise RuntimeError(f"close saw {late}")

            def close(self):
                self.closed = True
                raise PermissionError("close failed")

        self.bridge.worker_state["world"] = World()
        self.bridge.worker_state["credentials"] = []
        with self.assertRaises(RuntimeError) as caught:
            self.bridge.worker_close()
        reply = self.bridge.worker_error_reply(caught.exception)
        self.assertIn(late, reply["credentials"])
        self.assertNotIn(late, reply["error"])
        self.assertIn("[redacted]", reply["error"])
        self.assertTrue(self.bridge.worker_state.get("world") is None)

    def test_walk_secrets_keeps_direct_credentials_and_skips_nested_notes(self):
        direct = "synthetic-direct-pass-1"
        listed = "synthetic-list-pass-2"
        nested_note = "synthetic-nested-pass-7k"
        sibling = "ordinary note beside the password"
        venmo_pass = "synthetic" + "-venmo-pass-" + "22"
        inner = "synthetic" + "-inner-pass-" + "3"

        class Task:
            supervisor = {
                "password": direct,
                "access_token": [listed, {"note": "not a credential"}],
                "api_key": {
                    "hint": sibling,
                    "current": nested_note,
                },
                "account_passwords": [{"account_name": "venmo", "password": venmo_pass}],
                "profile": {"name": "Ada Lovelace", "password": [inner]},
            }
            ground_truth = None

        class World:
            task = Task()
            models = None

        found = self.bridge.task_credentials(World())
        self.assertIn(direct, found)
        self.assertIn(listed, found)
        self.assertIn(venmo_pass, found)
        self.assertIn(inner, found)
        self.assertIn(nested_note, found)
        self.assertIn(sibling, found)
        self.assertIn("not a credential", found)
        self.assertNotIn("Ada Lovelace", found)
        self.assertNotIn("venmo", found)

    def test_each_stored_spelling_of_a_declared_credential_is_redacted(self):
        secret = "Qw" + " " + "x/y" + "+z"
        encoded = quote(secret, safe="!~*'()")
        lowered = self.bridge._percent_lower(encoded)
        form = encoded.replace("%20", "+")
        form_lower = lowered.replace("%20", "+")
        standard = base64.b64encode(secret.encode("utf-8")).decode("ascii")
        standard_bare = standard.rstrip("=")
        url = standard.replace("+", "-").replace("/", "_")
        url_bare = url.rstrip("=")
        split = secret[:4] + "\n" + secret[4:]
        changed = secret.upper()
        self.assertNotEqual(encoded, lowered)
        self.assertNotEqual(form, encoded)
        self.assertNotEqual(changed, secret)
        pieces = [
            secret,
            encoded,
            lowered,
            form,
            form_lower,
            standard,
            standard_bare,
            url,
            url_bare,
            split,
            changed,
        ]
        redacted = self.bridge.redact_trace("\n".join(["keep", *pieces, "tail"]), [secret])
        for value in pieces:
            self.assertNotIn(value, redacted)
        self.assertIn("keep", redacted)
        self.assertIn("tail", redacted)
        self.assertEqual(self.bridge.redact_trace("ada", ["ada"]), "ada")
        self.assertEqual(self.bridge.redact_trace("ADA", ["ada"]), "ADA")

    def test_an_ordinary_declared_word_is_redacted_everywhere(self):
        redacted = self.bridge.redact_trace("leave a note and then Note the result", ["note"])
        self.assertNotIn("note", redacted)
        self.assertNotIn("Note", redacted)
        self.assertIn("leave a [redacted] and then [redacted] the result", redacted)

    def test_empty_secret_list_warns_and_omitted_list_does_not(self):
        with self.assertWarns(UserWarning) as caught:
            opted_out = self.bridge.resolve_harness_secrets([])
        self.assertEqual(opted_out, [])
        self.assertIn("disables harness-secret redaction", str(caught.warning))
        with warnings.catch_warnings(record=True) as recorded:
            warnings.simplefilter("always")
            resolved = self.bridge.resolve_harness_secrets(
                None, {"OPENAI_API_KEY": "synthetic-key-value"}
            )
        self.assertEqual(recorded, [])
        self.assertEqual(resolved, ["synthetic-key-value"])

    def test_close_recollects_credentials_before_checks_are_stored(self):
        early = "synthetic-early-pass-11"
        late = "synthetic-late-pass-22"

        class Task:
            def __init__(self):
                self.supervisor = {"password": early}
                self.ground_truth = None

        class World:
            def __init__(self):
                self.task = Task()
                self.models = None
                self.closed = False

            def evaluate(self):
                self.task.supervisor["access_token"] = late
                tracker = Tracker()
                tracker.passes = []
                tracker.failures = [
                    {
                        "requirement": f"used {late}",
                        "trace": f"{early} {late}",
                        "label": late,
                    }
                ]
                return tracker

            def close(self):
                self.closed = True
                raise PermissionError(f"close {late}")

        world = World()
        self.bridge.worker_state["world"] = world
        self.bridge.worker_state["credentials"] = [early]
        result = self.bridge.worker_close()
        blob = " ".join(
            [
                result["checks"][0]["requirement"],
                result["checks"][0]["message"],
                result["checks"][0].get("label", ""),
                result["close_warning"],
            ]
        )
        self.assertNotIn(early, blob)
        self.assertNotIn(late, blob)
        self.assertIn(early, result["credentials"])
        self.assertIn(late, result["credentials"])
        self.assertIn("[redacted]", blob)
        self.assertNotIn("credentials", self.bridge.worker_state)

    def test_close_warning_redacts_before_the_500_cut(self):
        secret = "synthetic-close-warn-secret"
        token = "".join(["AKIA", "ABCDEFGHIJKLMNOP"])

        def stored(body: str, creds: list[str]) -> str:
            class World:
                def evaluate(self):
                    return Tracker()

                def close(self):
                    raise RuntimeError(body)

            self.bridge.worker_state["world"] = World()
            self.bridge.worker_state["credentials"] = creds
            warning = self.bridge.worker_close()["close_warning"]
            self.assertLessEqual(len(warning), 500)
            self.assertFalse(
                warning.endswith(
                    ("[", "[r", "[re", "[red", "[reda", "[redac", "[redact", "[redacte")
                )
            )
            return warning

        # The credential starts at index 495, so a cut-then-redact would keep "synth".
        credential = stored("q" * 495 + secret, [secret])
        self.assertNotIn(secret, credential)
        self.assertNotIn(secret[:5], credential)
        self.assertEqual(credential, "q" * 495)

        shaped = stored("q" * 495 + token, [])
        self.assertNotIn(token, shaped)
        self.assertNotIn(token[:8], shaped)
        self.assertEqual(shaped, "q" * 495)

    def test_close_warning_redacts_without_a_credentials_field(self):
        secret = "synthetic-close-warn-secret"

        class Worker:
            def call(self, _payload):
                return {
                    "success": True,
                    "pass_count": 1,
                    "fail_count": 0,
                    "num_tests": 1,
                    "difficulty": 1,
                    "close_warning": f"closed {secret} tail",
                }

            def close(self):
                return None

            def remembered_credentials(self):
                return [secret]

        self.bridge.SESSIONS["warn-session"] = Worker()
        result = self.bridge.close_world("warn-session")
        self.assertNotIn(secret, result["close_warning"])
        self.assertIn("[redacted]", result["close_warning"])

    def test_empty_credentials_list_still_redacts_a_remembered_password(self):
        secret = "late-close-password-91"

        class Worker:
            def call(self, _payload):
                return {
                    "success": True,
                    "pass_count": 1,
                    "fail_count": 0,
                    "num_tests": 1,
                    "difficulty": 1,
                    "credentials": [],
                    "close_warning": f"closed {secret} tail",
                }

            def close(self):
                return None

            def remembered_credentials(self):
                return [secret]

        self.bridge.SESSIONS["empty-creds"] = Worker()
        result = self.bridge.close_world("empty-creds")
        self.assertNotIn(secret, result["close_warning"])
        self.assertIn("[redacted]", result["close_warning"])

    def test_broken_pipe_on_close_keeps_a_password_learned_mid_episode(self):
        import threading

        changed = "changed-app-password-91"

        class Stdin:
            def write(self, _payload):
                raise BrokenPipeError("write")

            def flush(self):
                return None

        class Proc:
            stdin = Stdin()
            stdout = object()

            def poll(self):
                return None

        worker = self.bridge.SessionWorker.__new__(self.bridge.SessionWorker)
        worker._proc = Proc()
        worker._known = [changed]
        worker._stderr_text = ""
        worker._stderr_lock = threading.Lock()
        worker._stderr_thread = threading.Thread()
        with self.assertRaises(self.bridge.BridgeError) as caught:
            worker.call({"op": "close"})
        self.assertIn(changed, caught.exception.credentials)
        stored = self.bridge.redact_trace(f"row {changed}", caught.exception.credentials)
        self.assertNotIn(changed, stored)

    def test_opt_out_warning_is_printed_once(self):
        self.bridge.reset_harness_opt_out_warning()
        with warnings.catch_warnings(record=True) as first:
            warnings.simplefilter("always")
            self.bridge.resolve_harness_secrets([])
            self.bridge.resolve_harness_secrets([])
        self.assertEqual(len(first), 1)
        self.bridge.reset_harness_opt_out_warning()

    def test_doubly_escaped_password_is_redacted_in_a_close_warning(self):
        secret = 'p"ss\\word'
        once = json.dumps(secret)[1:-1]
        twice = json.dumps(once)[1:-1]
        self.assertNotEqual(twice, once)
        self.assertNotIn(twice, self.bridge.redact_trace(twice, [secret]))

        class World:
            def evaluate(self):
                return Tracker()

            def close(self):
                raise RuntimeError(f"closed {twice}")

        self.bridge.worker_state["world"] = World()
        self.bridge.worker_state["credentials"] = [secret]
        warning = self.bridge.worker_close()["close_warning"]
        self.assertNotIn(twice, warning)
        self.assertNotIn(secret, warning)

    def test_missing_appworld_root_is_not_the_current_directory(self):
        previous = os.environ.pop("APPWORLD_ROOT", None)
        try:
            with self.assertRaisesRegex(RuntimeError, "APPWORLD_ROOT"):
                self.bridge.require_appworld_root()
            with self.assertRaisesRegex(RuntimeError, "APPWORLD_ROOT"):
                self.bridge.task_base_copy_dir("task_1", "loopiter-run")
        finally:
            if previous is not None:
                os.environ["APPWORLD_ROOT"] = previous

    def test_declared_credentials_use_a_minimum_length_and_encoded_spellings(self):
        self.assertEqual(self.bridge._credential_text("welcome"), "welcome")
        self.assertEqual(self.bridge._credential_text("pass"), "pass")
        self.assertIsNone(self.bridge._credential_text("ada"))
        secret = 'p"ss\\word'
        encoded = self.bridge._secret_spellings(secret)
        text = " ".join(["raw", secret, "url", encoded[1], "json", encoded[2], "keep"])
        redacted = self.bridge.redact_trace(text, [secret])
        self.assertNotIn(secret, redacted)
        self.assertNotIn(encoded[1], redacted)
        self.assertNotIn(encoded[2], redacted)
        self.assertIn("[redacted]", redacted)
        self.assertIn("keep", redacted)

    def test_credential_length_matches_code_points_and_the_shared_trim(self):
        self.assertIsNone(self.bridge._credential_text("😀😀"))
        self.assertEqual(self.bridge._credential_text("\ufeffabcd"), "abcd")
        self.assertEqual(self.bridge._credential_text("\x85abcd\x85"), "abcd")
        dotted = "\u0130nside"
        self.assertNotIn(dotted, self.bridge.redact_trace(f"see {dotted} now", ["inside"]))
        self.assertIn("[redacted]", self.bridge.redact_trace(f"see {dotted} now", ["inside"]))
        dotless = "l\u0131mit"
        self.assertNotIn(dotless, self.bridge.redact_trace(f"see {dotless} now", ["limit"]))
        self.assertIn("[redacted]", self.bridge.redact_trace(f"see {dotless} now", ["limit"]))

    def test_shaped_tokens_glued_to_a_word_are_redacted(self):
        jwt = "".join(["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ1c2VyIn0.", "signaturevalue"])
        aws = "".join(["AKIA", "ABCDEFGHIJKLMNOP"])
        sk = "".join(["sk-", "bare", "secretvalue99"])
        long_key = "".join(["sk-", "abcd", "efghijklmnop"])
        proj_key = "".join(["sk-", "pro", "j-", "abcd", "efghijklmnop"])
        text = self.bridge.redact_trace(f"key{jwt} key{aws} {sk}", [])
        self.assertNotIn(jwt, text)
        self.assertNotIn(aws, text)
        self.assertNotIn(sk, text)
        ordinary = " ".join(
            [
                "risk-assessment",
                "task-runner",
                "desk-lamp",
                "risk-assessmentsummary",
                "task-scheduler-config",
                "risk-based-approach-for-review",
                "flask-restful-extension",
            ]
        )
        self.assertEqual(self.bridge.redact_trace(ordinary, []), ordinary)
        self.assertIn(long_key, self.bridge.redact_trace(f"key{long_key}", []))
        short_key = "".join(["sk-", "abcd", "wxyz"])
        self.assertIn(short_key, self.bridge.redact_trace(f"key{short_key}", []))
        aws_then_digit = "".join(["AKIA", "ABCDEFGHIJKLMNOP", "9"])
        self.assertNotIn(aws, self.bridge.redact_trace(aws_then_digit, []))
        for key in (long_key, proj_key, short_key):
            for escape in ("\\n", "\\t"):
                self.assertNotIn(key, self.bridge.redact_trace(f"note{escape}{key}", []))
        unicode_escape = "x\\u000a"
        for key in (long_key, proj_key):
            self.assertNotIn(key, self.bridge.redact_trace(f"{unicode_escape}{key} tail", []))

    def test_every_single_newline_split_of_an_84_character_secret_is_redacted(self):
        alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        secret = (alphabet * 2)[:84]
        self.assertEqual(len(secret), 84)
        self.assertFalse(any("\n" in value for value in self.bridge._secret_spellings(secret)))
        for index in range(1, len(secret)):
            head, tail = secret[:index], secret[index:]
            self.assertEqual(self.bridge.redact_trace(f"{head}\n{tail}", [secret]), "[redacted]")
            self.assertEqual(self.bridge.redact_trace(f"{head}\r\n{tail}", [secret]), "[redacted]")
        doubled = f"{secret[:4]}\n\n{secret[4:]}"
        self.assertNotEqual(self.bridge.redact_trace(doubled, [secret]), "[redacted]")
        self.assertEqual(
            self.bridge.redact_trace(f"{secret[:4]}\r{secret[4:]}", [secret]), "[redacted]"
        )
        self.assertEqual(
            self.bridge.redact_trace(f"{secret[:4]}\t{secret[4:]}", [secret]), "[redacted]"
        )
        self.assertNotEqual(
            self.bridge.redact_trace(f"{secret[:4]}\t\t{secret[4:]}", [secret]), "[redacted]"
        )

    def test_a_dead_worker_still_delivers_flushed_close_credentials(self):
        late = "late-close-credential-91"

        class DeadWorker:
            def call(self, _payload):
                raise RuntimeError("Worker closed its result pipe.")

            def close_credentials_from_stderr(self):
                return [late]

            def close(self):
                return None

        self.bridge.SESSIONS["dead-session"] = DeadWorker()
        with self.assertRaises(self.bridge.BridgeError) as caught:
            self.bridge.close_world("dead-session")
        self.assertIn(late, caught.exception.credentials)
        self.assertIn("result pipe", str(caught.exception))

    def test_release_does_not_score_the_task(self):
        world = FakeWorld()
        called = []
        world.evaluate = lambda: called.append(True)
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_release()
        self.assertEqual(result["released"], True)
        self.assertEqual(called, [])
        self.assertTrue(world.closed)
        self.assertNotIn("world", self.bridge.worker_state)

    def test_check_trace_redacts_task_credentials_and_tokens(self):
        credential = "synthetic-app-password-9f3a"
        token = ".".join(("eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJzcG90aWZ5In0", "signaturevalue"))
        self.bridge.worker_state["credentials"] = [credential, "welcome"]
        world = FakeWorld()
        tracker = Tracker()
        tracker.passes = [{"requirement": "inbox was updated", "label": "kept"}]
        tracker.failures = [
            {
                "requirement": f"answer matches {credential}",
                "trace": f"HEAD {credential} {token} welcome checklist TAIL",
                "label": credential,
            }
        ]
        world.evaluate = lambda: tracker
        self.bridge.worker_state["world"] = world
        result = self.bridge.worker_close()
        failed = result["checks"][1]
        blob = " ".join(
            [
                result["checks"][0]["requirement"],
                failed["requirement"],
                failed["message"],
                failed.get("label", ""),
            ]
        )
        self.assertNotIn(credential, blob)
        self.assertNotIn(token, blob)
        self.assertIn("[redacted]", blob)
        self.assertNotIn("welcome", failed["message"])
        self.assertIn("checklist", failed["message"])
        self.assertIn("HEAD", failed["message"])
        self.assertIn("TAIL", failed["message"])
        self.assertNotIn("credentials", self.bridge.worker_state)

    def test_show_api_doc_request_formats(self):
        call = {"app_name": "api_docs", "api_name": "show_api_doc"}
        args = {"app_name": "mail", "api_name": "get_messages"}
        url = "/api_docs/show_api_doc?app_name=mail&api_name=get%5Fmessages"
        for request in [
            {**call, "query": args},
            {**call, "data": args},
            {**call, "data": json.dumps(args)},
            {"url": "/api_docs/show_api_doc", "body": json.dumps(args)},
            {"url": "https://example.invalid" + url},
            {"url": "/api_docs/api_doc?app_name=mail", "data": {"api_name": ["get_messages"]}},
        ]:
            with self.subTest(request=request):
                self.assertEqual(
                    self.bridge.doc_lookup(request), {"app": "mail", "api": "get_messages"}
                )
        for request in [
            None,
            {},
            {"url": "http://["},
            {"url": "/mail/show_api_doc", "data": args},
            {**call, "api_name": "show_api_descriptions", "data": args},
            {**call, "body": "{"},
            {**call, "data": {"app_name": "mail"}},
            {**call, "query": {**args, "api_name": 5}},
            {**call, "data": {**args, "app_name": "invalid.name"}},
        ]:
            with self.subTest(request=request):
                self.assertIsNone(self.bridge.doc_lookup(request))

        tracker = types.SimpleNamespace(requests=[{"url": url}, None, {**call, "data": args}])
        world = types.SimpleNamespace(requester=types.SimpleNamespace(request_tracker=tracker))
        self.assertEqual(
            self.bridge.execution_calls(world, "", 1)["doc_lookups"],
            [{"app": "mail", "api": "get_messages"}],
        )
        self.assertEqual(self.bridge.execution_calls(world, "", 3)["doc_lookups"], [])
        self.assertEqual(self.bridge.execution_calls(object(), "", None)["doc_lookups"], [])

    def test_public_catalog_and_action_metrics(self):
        class Task:
            api_docs = {"venmo": {"login": {}}, "spotify": {"show_song_library": {}}}

        self.assertEqual(
            self.bridge.public_api_names(Task()), ["spotify.show_song_library", "venmo.login"]
        )
        action = (
            "# apis.api_docs.fake()\n"
            "print('apis.api_docs.fake()')\n"
            "apis.api_docs.show_api_doc()\n"
            "apis.supervisor.complete_task()"
        )
        self.assertEqual(
            self.bridge.action_calls(action), {"doc_lookup_calls": 1, "complete_task_called": True}
        )

        class Tracker:
            requests = [
                {"app_name": "api_docs"},
                {"url": "/api_docs/description"},
                {"app_name": "supervisor", "api_name": "complete_task"},
            ]

        class World:
            class requester:
                request_tracker = Tracker()

        self.assertEqual(
            self.bridge.execution_calls(World(), "", 0),
            {
                "doc_lookup_calls": 2,
                "doc_lookups": [],
                "complete_task_called": True,
            },
        )
        self.assertEqual(
            self.bridge.execution_calls(World(), action, 3),
            {
                "doc_lookup_calls": 0,
                "doc_lookups": [],
                "complete_task_called": False,
            },
        )

    def test_live_exec_output_keeps_task_credentials(self):
        credential = "synthetic-app-password-9f3a"

        class ExecWorld:
            def execute(self, code):
                return f"printed {credential}"

            def task_completed(self):
                return False

        self.bridge.worker_state["world"] = ExecWorld()
        self.bridge.worker_state["credentials"] = [credential]
        result = self.bridge.worker_exec("print(1)")
        self.assertIn(credential, result["output"])


if __name__ == "__main__":
    unittest.main()
