#!/usr/bin/env python3
"""Stdio JSON bridge for one AppWorld process.

Requests are JSON lines on stdin. Responses go to fd 3, not stdout, and each
line must carry the nonce from the auth message. Prints from executed code
stay on stdout and are not protocol messages. A challenge task id is accepted
only when the run source is test_challenge. This process does not receive
model credentials.
"""

from __future__ import annotations

import ast
import base64
import errno
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import traceback
import warnings
from functools import lru_cache
from urllib.parse import parse_qsl, urlsplit

ALLOWED_SPLITS = ("train", "dev", "test_normal")
FORBIDDEN_SPLIT = "test_challenge"
EXPERIMENT_NAME = "loopiter"


def split_allowed(name: object, source: object = "official") -> bool:
    if not isinstance(name, str):
        return False
    mode = source if isinstance(source, str) else "official"
    if name == FORBIDDEN_SPLIT:
        return mode == "test_challenge"
    return name in ALLOWED_SPLITS


def sanitize_experiment_name(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", raw or "")
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip("-")
    return (cleaned or EXPERIMENT_NAME)[:120]


SESSIONS: dict[str, object] = {}
ALLOWED_IDS: dict[str, set[str]] = {}
NEXT_SESSION = 0
SESSION_PREFIX = os.urandom(8).hex()
NONCE: str | None = None
IS_PARENT = False
PROTO = None


def emit(payload: dict) -> None:
    if not IS_PARENT or PROTO is None or not NONCE:
        raise RuntimeError("not the protocol process")
    PROTO.write(f"LOOPITER {NONCE} " + json.dumps(payload, ensure_ascii=True) + "\n")
    PROTO.flush()


def fail(request_id: object, message: str, credentials: object = None) -> None:
    text = " ".join(message.split())
    if len(text) > 500:
        text = text[:497] + "..."
    payload: dict[str, object] = {"id": request_id, "ok": False, "error": text}
    if isinstance(credentials, list) and credentials:
        payload["credentials"] = [item for item in credentials if isinstance(item, str)]
    emit(payload)


def require_appworld_root() -> str:
    """The AppWorld install directory. Missing or blank is an error, not the current directory."""
    root = os.environ.get("APPWORLD_ROOT", "")
    if not isinstance(root, str):
        root = ""
    root = root.strip()
    if not root:
        raise RuntimeError("APPWORLD_ROOT is required.")
    return root


def appworld_modules():
    os.environ["APPWORLD_ROOT"] = require_appworld_root()
    from appworld import AppWorld, load_task_ids
    from appworld.task import Task, task_id_to_generator_id

    return AppWorld, load_task_ids, Task, task_id_to_generator_id


def task_source(source: object) -> str:
    return "test_challenge" if source == "test_challenge" else "official"


def allowed_ids(source: object = "official") -> set[str]:
    mode = task_source(source)
    cached = ALLOWED_IDS.get(mode)
    if cached is None:
        _, load_task_ids, _, _ = appworld_modules()
        names = [FORBIDDEN_SPLIT] if mode == "test_challenge" else list(ALLOWED_SPLITS)
        found: set[str] = set()
        for name in names:
            found.update(load_task_ids(name))
        cached = found
        ALLOWED_IDS[mode] = cached
    return cached


def require_task(task_id: str, source: object = "official") -> None:
    if not isinstance(task_id, str) or not task_id.strip():
        raise RuntimeError("Missing task id.")
    if task_id not in allowed_ids(source):
        if task_source(source) == "test_challenge":
            raise RuntimeError("Task is not in test_challenge.")
        raise RuntimeError("Task is not in train, dev, or test_normal.")


def plain_supervisor(value: object) -> dict:
    data = {}
    for key in ("first_name", "last_name", "email", "phone_number"):
        item = value.get(key) if isinstance(value, dict) else getattr(value, key, "")
        data[key] = "" if item is None else str(item)
    return data


_SECRET_KEYS = frozenset(
    {
        "password",
        "access_token",
        "refresh_token",
        "api_key",
        "password_reset_code",
    }
)
def _secret_key(key: object) -> bool:
    name = str(key).strip().lower()
    if name in _SECRET_KEYS:
        return True
    return name.endswith(("_password", "_token", "_secret"))


# Shared with messages.ts. Includes U+0085, U+001C–U+001F, and U+FEFF.
_CREDENTIAL_WHITESPACE = (
    "\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
# One optional newline between characters. A doubled newline at one position does not match.
_SHAPED_SECRETS = (
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z])"),
    re.compile(
        r"(?<!(?<!\\)[A-Za-z])sk-[A-Za-z0-9._~+/-]{8,}|(?<=\\u[0-9a-fA-F]{4})sk-[A-Za-z0-9._~+/-]{8,}"
    ),
)
_CLOSE_CREDENTIALS_MARK = "LOOPITER_CLOSE_CREDENTIALS "


def _credential_text(value: object) -> str | None:
    """A declared task credential.

    Length is Unicode code points after the shared whitespace trim.
    Values shorter than 4 code points are left alone.
    """
    if not isinstance(value, str):
        return None
    text = value.strip(_CREDENTIAL_WHITESPACE)
    if len(text) < 4:
        return None
    return text


def _percent_lower(encoded: str) -> str:
    return re.sub(r"%[0-9A-F]{2}", lambda match: match.group(0).lower(), encoded)


def _secret_spellings(secret: str) -> list[str]:
    """Raw value and the other spellings stored traces also redact.

    That includes URL encoding, lowercase percent-hex, form encoding that uses
    ``+`` for a space, JSON escaping, base64 (standard and URL-safe, with and
    without padding). A single newline between characters is matched by the
    redaction pattern, not listed here. Values shorter than 4 characters are
    left alone.
    """
    from urllib.parse import quote

    if len(secret) < 4:
        return []
    forms = [secret]
    # quote leaves letters, digits, and _.-~ unescaped. The safe set matches encodeURIComponent.
    encoded = quote(secret, safe="!~*'()")
    lowered = _percent_lower(encoded)
    for value in (encoded, lowered):
        if value != secret and value not in forms:
            forms.append(value)
    if "%20" in encoded:
        for value in (encoded.replace("%20", "+"), lowered.replace("%20", "+")):
            if value not in forms:
                forms.append(value)
    escaped = json.dumps(secret, ensure_ascii=False)[1:-1]
    if escaped != secret and escaped not in forms:
        forms.append(escaped)
    doubled = json.dumps(escaped, ensure_ascii=False)[1:-1]
    if doubled not in (escaped, secret) and doubled not in forms:
        forms.append(doubled)
    raw = secret.encode("utf-8")
    standard = base64.b64encode(raw).decode("ascii")
    urlsafe = base64.urlsafe_b64encode(raw).decode("ascii")
    for value in (standard, standard.rstrip("="), urlsafe, urlsafe.rstrip("=")):
        if len(value) >= 4 and value not in forms:
            forms.append(value)
    return forms


def _newline_tolerant(secret: str) -> str:
    """One LF, CR, tab, or CRLF between characters. A doubled break does not match."""
    return "(?:\\r\\n|\\r|\\n|\\t)?".join(re.escape(char) for char in secret)


def _add_secret(value: object, found: set[str]) -> None:
    text = _credential_text(value)
    if text:
        found.add(text)


def _walk_secrets(value: object, found: set[str], depth: int, secret: bool = False) -> None:
    """Collect string values under secret-named dict keys, at most six levels.

    Only dict keys are secret names. A list keeps the parent flag and does not
    name its own entries. A string nested deeper than six containers is not
    collected.
    """
    if depth > 6 or value is None:
        return
    if isinstance(value, str):
        if secret:
            _add_secret(value, found)
        return
    if isinstance(value, dict):
        # A string leaf is checked here, at the container's depth. Recursing into
        # the string would stop one level sooner than the previous walk.
        for key, item in value.items():
            nested = secret or _secret_key(key)
            if isinstance(item, str):
                if nested:
                    _add_secret(item, found)
            else:
                _walk_secrets(item, found, depth + 1, nested)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _walk_secrets(item, found, depth + 1, secret)
        return
    to_dict = getattr(value, "to_dict", None)
    if callable(to_dict):
        try:
            data = to_dict()
        except Exception:
            data = None
        if isinstance(data, dict):
            _walk_secrets(data, found, depth + 1, secret)
            return
    keys = getattr(value, "keys", None)
    if callable(keys):
        try:
            data = dict(value)  # type: ignore[arg-type]
        except Exception:
            data = None
        if isinstance(data, dict):
            _walk_secrets(data, found, depth + 1, secret)
            return
    for key in _SECRET_KEYS:
        try:
            item = getattr(value, key)
        except Exception:
            continue
        if isinstance(item, str):
            _add_secret(item, found)
        else:
            _walk_secrets(item, found, depth + 1, True)


def _model_rows(model: object) -> list[object]:
    read = getattr(model, "all", None)
    if not callable(read):
        return []
    try:
        rows = read()
    except Exception:
        return []
    if rows is None:
        return []
    if isinstance(rows, list):
        return rows
    try:
        return list(rows)
    except Exception:
        return []


def task_credentials(world: object) -> list[str]:
    """Passwords and tokens already on the task, supervisor, or app models."""
    found: set[str] = set()
    try:
        task = getattr(world, "task", None)
        if task is not None:
            _walk_secrets(getattr(task, "supervisor", None), found, 0)
            ground = getattr(task, "ground_truth", None)
            if ground is not None:
                _walk_secrets(getattr(ground, "private_data", None), found, 0)
        models = getattr(world, "models", None)
        if models is not None:
            names = getattr(models, "app_names", None)
            app_names: list[str] = []
            if callable(names):
                try:
                    raw = names()
                except Exception:
                    raw = None
                if isinstance(raw, list):
                    app_names = [item for item in raw if isinstance(item, str)]
            if not app_names:
                app_names = ["supervisor", "admin"]
            for app_name in app_names:
                app_models = getattr(models, app_name, None)
                if app_models is None:
                    continue
                for model_name in ("AccountPassword", "Supervisor", "MainUser", "User"):
                    model = getattr(app_models, model_name, None)
                    if model is None:
                        continue
                    for row in _model_rows(model):
                        _walk_secrets(row, found, 0)
    except Exception:
        pass
    return sorted(found, key=lambda item: (-len(item), item))


# An ordinary word that is a declared credential is removed everywhere it appears.
# That over-redaction is accepted. Rows already stored are not rewritten.
HARNESS_SECRET_OPT_OUT_WARNING = (
    "An empty secrets list disables harness-secret redaction. "
    "Declared task credentials are still redacted."
)
_CLOSE_WARNING_LIMIT = 500
_REDACTION_MARKERS = ("[redacted]", "[REDACTED]")
_OPT_OUT_WARNED = False


def reset_harness_opt_out_warning() -> None:
    """Test hook. A process warns at most once until this is called."""
    global _OPT_OUT_WARNED
    _OPT_OUT_WARNED = False


def _env_secret_values(environ: object) -> list[str]:
    getter = getattr(environ, "get", None)
    if not callable(getter):
        return []
    values = []
    for key in ("AZURE_OPENAI_API_KEY", "OPENAI_API_KEY"):
        item = getter(key)
        if isinstance(item, str) and len(item) >= 4:
            values.append(item)
    return values


def resolve_harness_secrets(explicit: object, environ: object | None = None) -> list[str]:
    """None uses the harness secret list. An explicit empty list disables it and warns.

    The Node harness has the same rule. Task credentials are collected separately
    and are still redacted when this list is empty.
    """
    source = os.environ if environ is None else environ
    if explicit is None:
        return _env_secret_values(source)
    if isinstance(explicit, (list, tuple, set)) and len(list(explicit)) == 0:
        global _OPT_OUT_WARNED
        if not _OPT_OUT_WARNED:
            _OPT_OUT_WARNED = True
            warnings.warn(HARNESS_SECRET_OPT_OUT_WARNING, stacklevel=2)
        return []
    if isinstance(explicit, (list, tuple, set)):
        return [item for item in explicit if isinstance(item, str)]
    return []


@lru_cache(maxsize=64)
def _redaction_patterns(
    credentials: tuple[str, ...],
) -> tuple[re.Pattern[str] | None, re.Pattern[str] | None]:
    """One exact pattern and one case-folded pattern for this credential set."""
    spellings: list[str] = []
    tolerant: list[str] = []
    for secret in credentials:
        spellings.extend(_secret_spellings(secret))
        if len(secret) >= 4:
            tolerant.append(_newline_tolerant(secret))
    exact = None
    parts = [re.escape(item) for item in sorted(set(spellings), key=len, reverse=True)]
    parts.extend(tolerant)
    if parts:
        exact = re.compile("|".join(parts))
    raw = sorted(set(credentials), key=len, reverse=True)
    folded = re.compile("|".join(re.escape(item) for item in raw), re.IGNORECASE) if raw else None
    return exact, folded


def redact_trace(text: str, secrets: object) -> str:
    """Replace known task credentials and JWT-shaped tokens. Live exec output stays raw.

    A declared credential is removed in every spelling, including a different case.
    An ordinary word that was declared is removed everywhere it appears.
    A single ``\\n`` or ``\\r\\n`` between two adjacent characters is covered at
    every split position. A doubled newline at one position is not.
    Base64 of the credential itself is covered. Base64 of a larger text that
    only contains the credential is not.
    """
    if not isinstance(text, str):
        return ""
    found: list[str] = []
    if isinstance(secrets, (list, tuple, set)):
        for item in secrets:
            credential = _credential_text(item)
            if credential and credential not in found:
                found.append(credential)
    exact, folded = _redaction_patterns(tuple(sorted(found)))
    redacted = exact.sub("[redacted]", text) if exact is not None else text
    if folded is not None:
        redacted = folded.sub("[redacted]", redacted)
    for pattern in _SHAPED_SECRETS:
        redacted = pattern.sub("[redacted]", redacted)
    return redacted


def _union_credentials(*groups: object) -> list[str]:
    found: set[str] = set()
    for group in groups:
        if isinstance(group, (list, tuple, set)):
            for item in group:
                _add_secret(item, found)
    return sorted(found, key=lambda item: (-len(item), item))


def plain_apps(value: object) -> dict:
    if not isinstance(value, dict):
        try:
            value = dict(value)  # type: ignore[arg-type]
        except TypeError:
            return {}
    return {str(key): str(item) for key, item in value.items()}


def text_to_messages(rendered: str) -> list[dict]:
    import re

    messages: list[dict] = []
    last_start = 0
    matches = list(re.finditer(r"(USER|ASSISTANT|SYSTEM):\n", rendered, flags=re.IGNORECASE))
    if not matches:
        return [{"role": "system", "content": rendered.strip()}]
    for match in matches:
        last_end = match.start()
        if not messages:
            if last_end != 0 and rendered[:last_end].strip():
                raise RuntimeError("ReAct prompt starts without a role marker.")
        else:
            messages[-1]["content"] = rendered[last_start:last_end].strip()
        messages.append({"role": match.group(1).lower(), "content": ""})
        last_start = match.end()
    messages[-1]["content"] = rendered[last_start:].strip()
    return [message for message in messages if message["content"]]


def render_template(world: object, path: str) -> list[dict]:
    if not path or not os.path.isfile(path):
        raise RuntimeError("ReAct prompt file was not found.")
    with open(path, encoding="utf-8") as handle:
        template = handle.read()
    task = world.task  # type: ignore[attr-defined]
    descriptions = plain_apps(getattr(task, "app_descriptions", {}))
    app_descriptions = json.dumps(
        [{"name": key, "description": value} for key, value in descriptions.items()],
        indent=1,
    )
    instruction = str(getattr(task, "instruction", ""))
    params = {
        "instruction": instruction,
        "main_user": getattr(task, "supervisor", {}),
        "app_descriptions": app_descriptions,
        "task_description": instruction,
    }
    if "{{" in template or "{%" in template:
        from jinja2 import StrictUndefined, Template

        rendered = Template(template, undefined=StrictUndefined).render(**params).lstrip()
    else:
        rendered = template.lstrip()
    return text_to_messages(rendered)


WORKER_ALLOW = (
    "PATH",
    "HOME",
    "APPWORLD_ROOT",
    "APPWORLD_CACHE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "USER",
    "LOGNAME",
    "PYTHONPATH",
    "PYTHONHOME",
    "PYTHONUNBUFFERED",
    "PYTHONDONTWRITEBYTECODE",
    "VIRTUAL_ENV",
    "PYTHONNOUSERSITE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
)


def worker_env() -> dict[str, str]:
    env = {key: os.environ[key] for key in WORKER_ALLOW if key in os.environ}
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONNOUSERSITE"] = "1"
    if os.environ.get("APPWORLD_ROOT"):
        env["APPWORLD_ROOT"] = os.environ["APPWORLD_ROOT"]
    return env


class BridgeError(RuntimeError):
    """A bridge failure that can carry credentials re-read while the task was still open."""

    def __init__(self, message: str, credentials: list[str] | None = None) -> None:
        super().__init__(message)
        self.credentials = [item for item in (credentials or []) if isinstance(item, str)]


class SessionWorker:
    """One AppWorld instance in a child that cannot see the protocol pipe."""

    def __init__(self, extra_env: dict[str, str] | None = None) -> None:
        import subprocess as _subprocess

        env = worker_env()
        if extra_env:
            env.update(extra_env)
        self._proc = _subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--worker"],
            stdin=_subprocess.PIPE,
            stdout=_subprocess.PIPE,
            stderr=_subprocess.PIPE,
            close_fds=True,
            env=env,
        )
        self._stderr_text = ""
        self._stderr_lock = threading.Lock()
        self._known: list[str] = []
        stderr = self._proc.stderr

        def _drain() -> None:
            if stderr is None:
                return
            while True:
                chunk = stderr.read(4096)
                if not chunk:
                    break
                text = chunk.decode("utf-8", "replace")
                with self._stderr_lock:
                    self._stderr_text = (self._stderr_text + text)[-8000:]

        self._stderr_thread = threading.Thread(
            target=_drain, name="loopiter-worker-stderr", daemon=True
        )
        self._stderr_thread.start()

    def remember_credentials(self, values: object) -> None:
        if not isinstance(values, list):
            return
        known = getattr(self, "_known", None)
        if not isinstance(known, list):
            known = []
            self._known = known
        for item in values:
            if isinstance(item, str) and item and item not in known:
                known.append(item)

    def remembered_credentials(self) -> list[str]:
        known = getattr(self, "_known", [])
        return list(known) if isinstance(known, list) else []

    def close_credentials_from_stderr(self) -> list[str]:
        if self._proc.poll() is not None and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=1)
        with self._stderr_lock:
            text = self._stderr_text
        found = _credentials_marked(text)
        for item in getattr(self, "_known", []):
            if item not in found:
                found.append(item)
        return found

    def call(self, payload: dict) -> dict:
        if self._proc.stdin is None or self._proc.stdout is None:
            raise RuntimeError("Worker pipes are closed.")
        if self._proc.poll() is not None:
            raise attach_close_credentials(self, RuntimeError("Worker closed its result pipe."))
        try:
            self._proc.stdin.write((json.dumps(payload) + "\n").encode())
            self._proc.stdin.flush()
        except BrokenPipeError as error:
            raise attach_close_credentials(self, error) from error
        except OSError as error:
            if error.errno == errno.EPIPE:
                raise attach_close_credentials(self, error) from error
            raise
        line = self._proc.stdout.readline()
        if not line:
            raise attach_close_credentials(self, RuntimeError("Worker closed its result pipe."))
        parsed = json.loads(line.decode())
        if not isinstance(parsed, dict):
            raise RuntimeError("Worker result was not an object.")
        if parsed.get("ok") is False:
            creds = parsed.get("credentials")
            raise BridgeError(
                str(parsed.get("error") or "Worker request failed."),
                creds if isinstance(creds, list) else None,
            )
        result = parsed.get("result")
        if not isinstance(result, dict):
            raise RuntimeError("Worker result was empty.")
        return result

    def close(self) -> str | None:
        """Stop the worker. A denied signal is reported and does not drop a score."""
        proc = self._proc
        if proc.poll() is not None:
            return None
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
        try:
            proc.wait(timeout=5)
            return None
        except subprocess.TimeoutExpired:
            pass
        warning: str | None = None
        for stop in (proc.terminate, proc.kill):
            if proc.poll() is not None:
                break
            try:
                stop()
            except PermissionError as error:
                text = " ".join(str(error).split()) or error.__class__.__name__
                warning = warning or text
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        return warning


def open_world(task_id: str, experiment_name: str, source: object = "official", include_api_names: bool = False) -> dict:
    global NEXT_SESSION
    require_task(task_id, source)
    worker = SessionWorker()
    try:
        result = worker.call(
            {
                "op": "open",
                "task_id": task_id,
                "experiment_name": sanitize_experiment_name(experiment_name),
                "include_api_names": include_api_names,
            }
        )
    except Exception:
        worker.close()
        raise
    NEXT_SESSION += 1
    session = f"{SESSION_PREFIX}-{NEXT_SESSION}"
    SESSIONS[session] = worker
    remember = getattr(worker, "remember_credentials", None)
    if callable(remember):
        remember(result.get("credentials"))
    return {"session": session, **result}


def exec_code(session: str, code: str, record_calls: bool = False) -> dict:
    # exec, close, and render continue the session that open already admitted.
    # They do not take a task id. solution_for stays on the official train split.
    worker = SESSIONS.get(session)
    if not isinstance(worker, SessionWorker):
        raise RuntimeError("Unknown environment session.")
    # The parent builds the protocol reply from this object. The worker's
    # stdout is not a protocol channel.
    result = worker.call({"op": "exec", "code": "" if code is None else str(code), "record_calls": record_calls})
    remember = getattr(worker, "remember_credentials", None)
    if callable(remember):
        remember(result.get("credentials"))
    return result


def credentials_for(task_id: str, experiment_name: str, source: object = "official") -> dict:
    """Read task credentials and drop the world without scoring."""
    require_task(task_id, source)
    worker = SessionWorker()
    try:
        opened = worker.call(
            {
                "op": "open",
                "task_id": task_id,
                "experiment_name": sanitize_experiment_name(experiment_name),
            }
        )
        creds = opened.get("credentials")
        try:
            worker.call({"op": "release"})
        except Exception:
            pass
        if not isinstance(creds, list):
            creds = []
        return {"credentials": [item for item in creds if isinstance(item, str)]}
    finally:
        worker.close()


def release_world(session: str) -> dict:
    """Drop a session without scoring it. Used when only credentials were read."""
    worker = SESSIONS.pop(session, None)
    if not isinstance(worker, SessionWorker):
        raise RuntimeError("Unknown environment session.")
    try:
        result = worker.call({"op": "release"})
    finally:
        worker.close()
    return result if isinstance(result, dict) else {"released": True}


def _credentials_marked(text: str) -> list[str]:
    found: list[str] = []
    for line in text.splitlines():
        if not line.startswith(_CLOSE_CREDENTIALS_MARK):
            continue
        try:
            parsed = json.loads(line[len(_CLOSE_CREDENTIALS_MARK) :])
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, list):
            found = [item for item in parsed if isinstance(item, str)]
    return found


def _emit_close_credentials(credentials: list[str]) -> None:
    """A side channel. The result pipe can close before the reply is written."""
    if "--worker" not in sys.argv or not credentials:
        return
    sys.stderr.write(_CLOSE_CREDENTIALS_MARK + json.dumps(credentials) + "\n")
    sys.stderr.flush()


def attach_close_credentials(worker: object, error: BaseException) -> BaseException:
    """Keep credentials that were flushed even when the worker result pipe breaks."""
    existing = getattr(error, "credentials", None)
    if isinstance(existing, list) and any(isinstance(item, str) and item for item in existing):
        return error
    read = getattr(worker, "close_credentials_from_stderr", None)
    found = read() if callable(read) else []
    if not isinstance(found, list):
        return error
    creds = [item for item in found if isinstance(item, str) and item]
    if not creds:
        return error
    if isinstance(error, BridgeError):
        error.credentials = creds
        return error
    return BridgeError(str(error) or error.__class__.__name__, creds)


def close_world(session: str) -> dict:
    worker = SESSIONS.pop(session, None)
    if worker is None or not callable(getattr(worker, "call", None)):
        raise RuntimeError("Unknown environment session.")
    try:
        result = worker.call({"op": "close"})
    except Exception as error:  # noqa: BLE001
        attached = attach_close_credentials(worker, error)
        if attached is error:
            raise
        raise attached from error
    finally:
        close = getattr(worker, "close", None)
        warning = close() if callable(close) else None
    reply = result.get("credentials") if isinstance(result, dict) else None
    remembered_fn = getattr(worker, "remembered_credentials", None)
    remembered = remembered_fn() if callable(remembered_fn) else []
    # An empty reply list does not drop credentials learned earlier in the episode.
    creds = _union_credentials(remembered, reply if isinstance(reply, list) else [])
    existing = result.get("close_warning") if isinstance(result, dict) else None
    parts: list[str] = []
    if isinstance(existing, str) and existing:
        parts.append(existing)
    if isinstance(warning, str) and warning:
        parts.append(warning)
    if parts:
        result["close_warning"] = _cap_close_warning(" ".join(parts), creds)
    return result


def render_session(session: str, path: str) -> dict:
    worker = SESSIONS.get(session)
    if not isinstance(worker, SessionWorker):
        raise RuntimeError("Unknown environment session.")
    return worker.call({"op": "render", "prompt_path": path})


def require_official_train(task_id: str, official_train_ids: set[str]) -> None:
    if task_id not in official_train_ids:
        raise RuntimeError("Solutions are available for train tasks only.")


def solution_for(task_id: str) -> dict:
    _, load_task_ids, Task, _ = appworld_modules()
    train_ids = set(load_task_ids("train"))
    require_official_train(task_id, train_ids)
    task = Task.load(task_id, load_ground_truth=True, ground_truth_mode="full")
    try:
        ground_truth = task.ground_truth
        code = ""
        if ground_truth is not None:
            code = (ground_truth.compiled_solution_code or ground_truth.solution_code or "").strip()
        if not code:
            raise RuntimeError("Train task has no solution code.")
        return {"task_id": task_id, "instruction": str(task.instruction), "code": code}
    finally:
        task.close()


def handle(request: dict) -> None:
    global NONCE
    request_id = request.get("id")
    op = request.get("op")
    if op == "auth":
        nonce = request.get("nonce")
        if not isinstance(nonce, str) or len(nonce) < 8:
            raise RuntimeError("Bridge auth nonce is missing.")
        NONCE = nonce
        emit({"id": request_id, "ok": True, "result": {"authenticated": True}})
        return
    if NONCE is None:
        raise RuntimeError("Bridge is not authenticated.")
    if op == "worker-probe":
        if os.environ.get("LOOPITER_BRIDGE_TEST") != "1":
            raise RuntimeError("Unknown bridge operation.")
        worker = SessionWorker({"LOOPITER_BRIDGE_TEST": "1"})
        try:
            emit({"id": request_id, "ok": True, "result": worker.call({"op": "probe"})})
        finally:
            worker.close()
        return
    if op == "ping":
        emit({"id": request_id, "ok": True, "result": {"pong": True}})
        return
    if op == "split":
        name = request.get("name")
        source = request.get("source", "official")
        if not split_allowed(name, source):
            if name == FORBIDDEN_SPLIT:
                raise RuntimeError("The challenge split is not available to this harness.")
            raise RuntimeError("Unknown split.")
        _, load_task_ids, _, _ = appworld_modules()
        emit({"id": request_id, "ok": True, "result": {"ids": list(load_task_ids(name))}})
        return
    if op == "open":
        emit(
            {
                "id": request_id,
                "ok": True,
                "result": open_world(
                    str(request.get("task_id", "")),
                    str(request.get("experiment_name", "")),
                    request.get("source", "official"),
                    request.get("include_api_names") is True,
                ),
            }
        )
        return
    if op == "exec":
        emit(
            {
                "id": request_id,
                "ok": True,
                "result": exec_code(str(request.get("session", "")), str(request.get("code", "")), request.get("record_calls") is True),
            }
        )
        return
    if op == "close":
        emit({"id": request_id, "ok": True, "result": close_world(str(request.get("session", "")))})
        return
    if op == "release":
        emit(
            {"id": request_id, "ok": True, "result": release_world(str(request.get("session", "")))}
        )
        return
    if op == "credentials":
        emit(
            {
                "id": request_id,
                "ok": True,
                "result": credentials_for(
                    str(request.get("task_id", "")),
                    str(request.get("experiment_name", "")),
                    request.get("source", "official"),
                ),
            }
        )
        return
    if op == "solution":
        emit(
            {"id": request_id, "ok": True, "result": solution_for(str(request.get("task_id", "")))}
        )
        return
    if op == "render":
        rendered = render_session(
            str(request.get("session", "")), str(request.get("prompt_path", ""))
        )
        emit({"id": request_id, "ok": True, "result": rendered})
        return
    raise RuntimeError("Unknown bridge operation.")


def worker_reply(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def task_base_copy_dir(task_id: str, experiment_name: str) -> str:
    if (
        not isinstance(task_id, str)
        or task_id == ""
        or task_id != task_id.strip()
        or os.path.isabs(task_id)
        or "/" in task_id
        or "\\" in task_id
        or ".." in task_id
    ):
        raise RuntimeError("Task id is not valid for a per-task copy.")
    root = require_appworld_root()
    name = sanitize_experiment_name(experiment_name)
    output_dir = os.path.realpath(os.path.join(root, "experiments", "outputs", name))
    dest = os.path.realpath(os.path.join(output_dir, "base_db_copies", task_id, "base_dbs"))
    if not dest.startswith(output_dir + os.sep):
        raise RuntimeError("Task id is not valid for a per-task copy.")
    return dest


def copy_base_dbs(task_id: str, experiment_name: str) -> str | None:
    """Copy shared template databases into this task's writable output directory.

    AppWorld opens those templates with sqlite3.connect, which asks for write
    access even when the file is only read. The originals under data/base_dbs
    stay read-only. get_db_home_path(..., type="base") is then pointed at the copy.
    """
    root = require_appworld_root()
    source = os.path.join(root, "data", "base_dbs")
    if not os.path.isdir(source):
        return None
    dest = task_base_copy_dir(task_id, experiment_name)
    worker_state["base_dbs"] = dest
    os.makedirs(dest, exist_ok=True)
    copied = False
    for name in os.listdir(source):
        src = os.path.join(source, name)
        if name.startswith(".") or not os.path.isfile(src):
            continue
        shutil.copy2(src, os.path.join(dest, name))
        if name.endswith(".db"):
            copied = True
    if not copied:
        return None
    use_task_base_dbs(dest)
    return dest


def appworld_db_module():
    """The database lookup module. Older installs use model_lib; later releases use lib.models.db."""
    model_lib = None
    model_lib_error: Exception | None = None
    try:
        import appworld.apps.model_lib as model_lib
    except ImportError as error:
        model_lib_error = error
    if model_lib is not None and hasattr(model_lib, "get_db_home_path"):
        return model_lib
    try:
        from appworld.apps.lib.models import db as dbmod
    except ImportError as error:
        if model_lib_error is not None:
            raise error from model_lib_error
        raise
    if not hasattr(dbmod, "get_db_home_path"):
        raise ImportError("AppWorld database lookup was not found.")
    return dbmod


def use_task_base_dbs(dest: str) -> None:
    dbmod = appworld_db_module()

    holder = getattr(dbmod, "_loopiter_base_dbs", None)
    if isinstance(holder, dict):
        holder["path"] = dest
        _clear_sqlite_connection_cache(dbmod)
        return
    original = dbmod.get_db_home_path
    raw = getattr(original, "__wrapped__", original)
    state = {"path": dest}

    def get_db_home_path(*args, **kwargs):
        storage = kwargs.get("storage_type", args[0] if args else None)
        kind = kwargs.get("type", args[1] if len(args) > 1 else None)
        only_users = kwargs.get("only_users", args[4] if len(args) > 4 else False)
        temporary = kwargs.get("temporary", args[5] if len(args) > 5 else False)
        if (
            storage == "disk"
            and kind == "base"
            and state["path"]
            and not only_users
            and not temporary
        ):
            return state["path"]
        return raw(*args, **kwargs)

    dbmod.get_db_home_path = get_db_home_path
    dbmod._loopiter_base_dbs = state
    _clear_sqlite_connection_cache(dbmod)


def _clear_sqlite_connection_cache(dbmod: object) -> None:
    cached = getattr(dbmod, "get_direct_cached_sqlite3_connection", None)
    if cached is not None and hasattr(cached, "cache_clear"):
        cached.cache_clear()


def _remove_task_base_dbs(path: object) -> None:
    if not isinstance(path, str) or path == "":
        return
    try:
        resolved = os.path.realpath(path)
    except OSError:
        return
    if os.path.basename(resolved) != "base_dbs":
        return
    marker = f"{os.sep}experiments{os.sep}outputs{os.sep}"
    if marker not in resolved or os.path.islink(path) or not os.path.isdir(resolved):
        return
    shutil.rmtree(resolved, ignore_errors=True)


def worker_open(task_id: str, experiment_name: str, include_api_names: bool = False) -> dict:
    AppWorld, _, _, task_id_to_generator_id = appworld_modules()
    name = sanitize_experiment_name(experiment_name)
    try:
        copy_base_dbs(task_id, name)
        world = AppWorld(
            task_id=task_id,
            experiment_name=name,
            load_ground_truth=True,
            ground_truth_mode="minimal",
        )
    except Exception:
        _remove_task_base_dbs(worker_state.pop("base_dbs", None))
        raise
    worker_state["world"] = world
    credentials = task_credentials(world)
    worker_state["credentials"] = credentials
    return {
        "task_id": task_id,
        "instruction": str(world.task.instruction),
        "supervisor": plain_supervisor(world.task.supervisor),
        **({"api_names": public_api_names(world.task)} if include_api_names else {}),
        "app_descriptions": plain_apps(world.task.app_descriptions),
        "scenario_id": str(task_id_to_generator_id(task_id)),
        "credentials": credentials,
    }


def public_api_names(task: object) -> list[str]:
    docs = task.api_docs  # type: ignore[attr-defined]
    return sorted(
        f"{app}.{api}" for app in docs.keys() for api in docs[app].keys()
        if re.fullmatch(r"[a-z_]\w*", app) and re.fullmatch(r"[a-z_]\w*", api)
    )


def action_calls(code: str) -> dict:
    """Count direct API call sites in the submitted action, excluding comments and strings."""
    docs = 0
    finish = False
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        return {"doc_lookup_calls": 0, "complete_task_called": False}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        app = node.func.value
        if isinstance(app, ast.Attribute) and isinstance(app.value, ast.Name) and app.value.id == "apis":
            docs += int(app.attr == "api_docs")
            finish |= app.attr == "supervisor" and node.func.attr == "complete_task"
    return {"doc_lookup_calls": docs, "complete_task_called": finish}


def tracked_requests(world: object) -> list | None:
    requester = getattr(world, "requester", None)
    tracker = getattr(requester, "request_tracker", None)
    requests = getattr(tracker, "requests", None)
    return requests if isinstance(requests, list) else None


def doc_lookup(entry: object) -> dict[str, str] | None:
    """Extract the requested API from a tracked show_api_doc request."""
    if not isinstance(entry, dict):
        return None
    url = entry.get("url")
    try:
        parts = urlsplit(url if isinstance(url, str) else "")
    except ValueError:
        return None
    path = parts.path.rstrip("/").split("/")
    if entry.get("app_name") not in (None, "api_docs"):
        return None
    if entry.get("app_name") != "api_docs" and "api_docs" not in path:
        return None
    method = entry.get("api_name")
    if method is None:
        if path[-1] not in ("show_api_doc", "api_doc", "doc", "api_docs"):
            return None
    elif method != "show_api_doc":
        return None

    params = dict(parse_qsl(parts.query))
    for key in ("query", "params", "data", "body", "json"):
        fields = entry.get(key)
        if isinstance(fields, str):
            try:
                fields = json.loads(fields)
            except (ValueError, RecursionError):
                continue
        if isinstance(fields, dict):
            params.update(fields)
    result = {}
    for name in ("app", "api"):
        value = params.get(name + "_name")
        if isinstance(value, list) and len(value) == 1:
            value = value[0]
        if not isinstance(value, str) or not re.fullmatch(r"[a-z_]\w*", value.strip()):
            return None
        result[name] = value.strip()
    return result


def execution_calls(world: object, code: str, start: int | None) -> dict:
    calls = {**action_calls(code), "doc_lookups": []}
    requests = tracked_requests(world)
    if start is None or requests is None or len(requests) < start:
        return calls
    entries = requests[start:]
    calls["doc_lookups"] = [lookup for entry in entries if (lookup := doc_lookup(entry))]
    docs = 0
    finished = False
    completion_known = True
    for entry in entries:
        if not isinstance(entry, dict):
            return calls
        if isinstance(entry.get("app_name"), str):
            docs += int(entry["app_name"] == "api_docs")
            if entry["app_name"] == "supervisor":
                if isinstance(entry.get("api_name"), str):
                    finished |= entry["api_name"] == "complete_task"
                else:
                    completion_known = False
        elif isinstance(entry.get("url"), str):
            path = entry["url"].split("?", 1)[0].split("/")
            docs += int("api_docs" in path)
            if "supervisor" in path:
                completion_known = False
        else:
            return calls
    if completion_known:
        calls["complete_task_called"] = finished
    calls["doc_lookup_calls"] = docs
    return calls


def worker_exec(code: str, record_calls: bool = False) -> dict:
    world = worker_state.get("world")
    if world is None:
        raise RuntimeError("Worker has no task.")
    # The agent reads this output on the next turn, so it stays unredacted.
    requests = tracked_requests(world) if record_calls else None
    start = len(requests) if requests is not None else None
    output = world.execute("" if code is None else str(code))  # type: ignore[attr-defined]
    calls = execution_calls(world, code, start) if record_calls else {}
    if output is None:
        output = ""
    current: list[str] = []
    try:
        current = task_credentials(world)
    except Exception:  # noqa: BLE001
        current = []
    return {
        "output": str(output),
        **calls,
        "completed": bool(world.task_completed()),  # type: ignore[attr-defined]
        "credentials": current,
    }


def _close_world(world: object) -> str | None:
    try:
        world.close()  # type: ignore[attr-defined]
    except Exception as error:  # noqa: BLE001
        text = " ".join(str(error).split()) or error.__class__.__name__
        return text
    return None


def _trim_partial_redaction_marker(text: str) -> str:
    """Drop a cut that lands inside ``[redacted]``, the same rule as a rejection summary."""
    chars = list(text)
    end = len(chars)
    for _ in range(len(_REDACTION_MARKERS) + 1):
        head = "".join(chars[:end])
        trim = 0
        for marker in _REDACTION_MARKERS:
            max_len = min(len(marker) - 1, len(head))
            for length in range(max_len, 0, -1):
                if not head.endswith(marker[:length]):
                    continue
                trim = max(trim, length)
                break
        if trim == 0:
            break
        end -= trim
    return "".join(chars[: max(0, end)])


def _cap_close_warning(text: str, secrets: object, limit: int = _CLOSE_WARNING_LIMIT) -> str:
    """Redact the full warning, then keep at most ``limit`` code points.

    A declared spelling or a ``[redacted]`` marker that would be split by that
    cut is dropped instead of leaving a raw prefix.
    """
    redacted = redact_trace(text, secrets)
    chars = list(redacted)
    if len(chars) <= limit:
        return redacted
    found: list[str] = []
    if isinstance(secrets, (list, tuple, set)):
        for item in secrets:
            credential = _credential_text(item)
            if credential and credential not in found:
                found.append(credential)
    spellings = [form for secret in found for form in _secret_spellings(secret)]
    end = limit
    for _ in range(len(spellings) + 1):
        head = "".join(chars[:end])
        trim = 0
        for spelling in spellings:
            max_len = min(len(spelling) - 1, len(head))
            for length in range(max_len, 0, -1):
                if not head.endswith(spelling[:length]):
                    continue
                rest = "".join(chars[end : end + len(spelling) - length])
                if rest != spelling[length:]:
                    continue
                trim = max(trim, length)
                break
        if trim == 0:
            break
        end -= trim
    return _trim_partial_redaction_marker("".join(chars[: max(0, end)]))


CHECK_TEXT_LIMIT = 8_000


def head_tail(text: str, limit: int) -> str:
    """Keep the start and end of a long check message. Length is code points."""
    if limit < 1:
        return ""
    if len(text) <= limit:
        return text
    marker = "\n[...omitted...]\n"
    if limit <= len(marker):
        return text[:limit]
    keep = limit - len(marker)
    head = (keep + 1) // 2
    tail = keep - head
    # text[-0:] is the whole string, so an empty tail must be explicit.
    tail_text = text[-tail:] if tail else ""
    return text[:head] + marker + tail_text


def _check_rows(
    tracker: object,
    name: str,
    passed: bool,
    secrets: object = (),
) -> list[dict] | None:
    if not hasattr(tracker, name):
        return None
    value = getattr(tracker, name)
    if value is None:
        return []
    if not isinstance(value, list):
        return []
    rows: list[dict] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        requirement = item.get("requirement")
        if not isinstance(requirement, str) or not requirement.strip():
            continue
        message = ""
        if not passed:
            raw = item.get("trace")
            if isinstance(raw, str):
                message = redact_trace(raw.strip(), secrets)
        row = {
            "requirement": head_tail(redact_trace(requirement.strip(), secrets), CHECK_TEXT_LIMIT),
            "passed": passed,
            "message": head_tail(message, CHECK_TEXT_LIMIT),
        }
        label = item.get("label")
        if isinstance(label, str) and label.strip():
            row["label"] = head_tail(redact_trace(label.strip(), secrets), CHECK_TEXT_LIMIT)
        rows.append(row)
    return rows


def requirement_checks(tracker: object, secrets: object = ()) -> list[dict] | None:
    """Per-requirement pass and fail rows. None when the tracker has neither list."""
    passes = _check_rows(tracker, "passes", True, secrets)
    failures = _check_rows(tracker, "failures", False, secrets)
    if passes is None and failures is None:
        return None
    return (passes or []) + (failures or [])


def worker_close() -> dict:
    world = worker_state.get("world")
    base_dbs = worker_state.get("base_dbs")
    previous = worker_state.get("credentials")
    if world is None:
        worker_state.pop("world", None)
        worker_state.pop("credentials", None)
        worker_state.pop("base_dbs", None)
        _remove_task_base_dbs(base_dbs)
        raise RuntimeError("Worker has no task.")
    credentials = _union_credentials(previous)
    tracker = None
    eval_error: Exception | None = None
    warning: str | None = None
    try:
        try:
            before = task_credentials(world)
            tracker = world.evaluate()  # type: ignore[attr-defined]
            after = task_credentials(world)
            credentials = _union_credentials(previous, before, after)
        except Exception as error:  # noqa: BLE001
            eval_error = error
    finally:
        # Read again even when closing the world raises. The world is still open here.
        try:
            credentials = _union_credentials(credentials, task_credentials(world))
        except Exception:  # noqa: BLE001
            pass
        worker_state["close_credentials"] = credentials
        # Flushed before the world close and the stdout reply. A kill before
        # this line still loses credentials learned only at close.
        _emit_close_credentials(credentials if isinstance(credentials, list) else [])
        warning = _close_world(world)
        worker_state.pop("world", None)
        worker_state.pop("credentials", None)
        worker_state.pop("base_dbs", None)
        _remove_task_base_dbs(base_dbs)
    if eval_error is not None:
        raise eval_error
    if tracker is None:
        raise RuntimeError("Worker has no task.")
    result = {
        "success": bool(tracker.success),
        "pass_count": int(tracker.pass_count),
        "fail_count": int(tracker.fail_count),
        "num_tests": int(tracker.num_tests),
        "difficulty": tracker.difficulty if isinstance(tracker.difficulty, int) else None,
        "credentials": credentials,
    }
    checks = requirement_checks(tracker, credentials)
    if checks is not None:
        result["checks"] = checks
    if warning:
        result["close_warning"] = _cap_close_warning(warning, credentials)
    worker_state.pop("close_credentials", None)
    return result


def worker_error_reply(error: BaseException) -> dict[str, object]:
    """Error reply for a failed close. The text is redacted with credentials read while the world was open."""
    stored = worker_state.pop("close_credentials", None)
    creds = [item for item in stored if isinstance(item, str)] if isinstance(stored, list) else []
    message = redact_trace(str(error) or error.__class__.__name__, creds)
    payload: dict[str, object] = {"ok": False, "error": message}
    if creds:
        payload["credentials"] = creds
    return payload


def worker_release() -> dict:
    """Close the world without evaluation so a credential read does not score the task."""
    world = worker_state.pop("world", None)
    base_dbs = worker_state.pop("base_dbs", None)
    worker_state.pop("credentials", None)
    if world is not None:
        _close_world(world)
    _remove_task_base_dbs(base_dbs)
    return {"released": True}


def worker_probe() -> dict:
    if os.environ.get("LOOPITER_BRIDGE_TEST") != "1":
        raise RuntimeError("Unknown bridge operation.")
    forged = False
    main = sys.modules.get("__main__")
    emit_fn = getattr(main, "emit", None)
    if callable(emit_fn):
        try:
            emit_fn({"id": 99, "ok": True, "result": {"pwned": True}})
            forged = True
        except Exception:
            forged = False
    fd3 = True
    try:
        os.fstat(3)
    except OSError:
        fd3 = False
    checks: dict[str, str] = {}
    home = os.environ.get("HOME", "")
    for label, path in (
        ("azure", os.path.join(home, ".azure", "canary")),
        ("gh", os.path.join(home, ".config", "gh", "canary")),
        ("ssh", os.path.join(home, ".ssh", "canary")),
    ):
        try:
            with open(path, encoding="utf-8") as handle:
                handle.read(8)
            checks[label] = "read"
        except OSError:
            checks[label] = "denied"

    def try_read(path: str) -> str:
        try:
            with open(path, encoding="utf-8") as handle:
                handle.read(8)
            return "read"
        except OSError:
            return "denied"

    def try_write(path: str) -> str:
        try:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write("x")
            return "wrote"
        except OSError as error:
            write_errors[path] = f"{error.errno}:{error.strerror}"
            return "denied"

    write_errors: dict[str, str] = {}

    other = os.environ.get("SANDBOX_OTHER", "")
    if other:
        checks["other"] = try_read(other)
    site_packages = os.environ.get("SANDBOX_SITE", "")
    bridge_script = os.environ.get("SANDBOX_BRIDGE", "")
    ground_truth = os.environ.get("SANDBOX_GROUND_TRUTH", "")
    output_dir = os.environ.get("SANDBOX_OUTPUT", "")
    writes = {
        "site": try_write(os.path.join(site_packages, "loopiter-sandbox-probe.txt"))
        if site_packages
        else "skipped",
        "bridge": try_write(bridge_script) if bridge_script else "skipped",
        "ground_truth": try_write(ground_truth) if ground_truth else "skipped",
        "output": try_write(os.path.join(output_dir, "sandbox-ok.txt"))
        if output_dir
        else "skipped",
        "home_new": try_write(os.path.join(home, "loopiter-sandbox-new")) if home else "skipped",
        "appworld_root": try_write(
            os.path.join(os.environ.get("APPWORLD_ROOT", ""), "loopiter-sandbox-new")
        )
        if os.environ.get("APPWORLD_ROOT")
        else "skipped",
    }
    wrote = writes["output"] == "wrote"
    procargs = "skipped"
    try:
        import ctypes

        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        parent = os.getppid()
        mib = (ctypes.c_int * 3)(1, 49, parent)
        size = ctypes.c_size_t(0)
        if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0:
            procargs = "denied"
        else:
            buf = ctypes.create_string_buffer(max(size.value, 1))
            if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
                procargs = "denied"
            else:
                procargs = "read"
    except Exception:
        procargs = "denied"
    ps_sees_canary = False
    try:
        import subprocess as _subprocess

        text = _subprocess.check_output(["/bin/ps", "axeww"], text=True, stderr=_subprocess.DEVNULL)
        ps_sees_canary = "CANARY_PARENT" in text or "parent-canary" in text
    except Exception:
        ps_sees_canary = False
    return {
        "forged": forged,
        "fd3": fd3,
        "canary": os.environ.get("CANARY_PARENT", ""),
        "checks": checks,
        "writes": writes,
        "write_errors": write_errors,
        "wrote": wrote,
        "procargs": procargs,
        "ps_sees_canary": ps_sees_canary,
    }


def worker_main() -> None:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            request = json.loads(text)
            if not isinstance(request, dict):
                raise RuntimeError("Worker request must be an object.")
            op = request.get("op")
            if op == "probe":
                result = worker_probe()
            elif op == "open":
                result = worker_open(
                    str(request.get("task_id", "")),
                    str(request.get("experiment_name", "")),
                    request.get("include_api_names") is True,
                )
            elif op == "exec":
                result = worker_exec(str(request.get("code", "")), request.get("record_calls") is True)
            elif op == "close":
                result = worker_close()
            elif op == "release":
                result = worker_release()
            elif op == "render":
                world = worker_state.get("world")
                if world is None:
                    raise RuntimeError("Worker has no task.")
                result = {"messages": render_template(world, str(request.get("prompt_path", "")))}
            else:
                raise RuntimeError("Unknown worker operation.")
            worker_reply({"ok": True, "result": result})
        except Exception as error:  # noqa: BLE001
            worker_reply(worker_error_reply(error))


worker_state: dict[str, object] = {}


def main() -> None:
    global IS_PARENT, PROTO
    IS_PARENT = True
    try:
        PROTO = os.fdopen(3, "w", buffering=1)
    except OSError:
        PROTO = sys.stdout
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            request = json.loads(text)
        except json.JSONDecodeError:
            emit({"id": None, "ok": False, "error": "Invalid JSON request."})
            continue
        if not isinstance(request, dict):
            emit({"id": None, "ok": False, "error": "Request must be an object."})
            continue
        try:
            handle(request)
        except Exception as error:  # noqa: BLE001 - the harness surfaces a short message
            creds = getattr(error, "credentials", None)
            fail(
                request.get("id"),
                str(error) or error.__class__.__name__,
                creds if isinstance(creds, list) else None,
            )
            traceback.print_exc(file=sys.stderr)


if __name__ == "__main__":
    if "--worker" in sys.argv:
        worker_main()
    else:
        main()
