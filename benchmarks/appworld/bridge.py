#!/usr/bin/env python3
"""Stdio JSON bridge for one AppWorld process.

Requests are JSON lines on stdin. Responses go to fd 3, not stdout, and each
line must carry the nonce from the auth message. Prints from executed code
stay on stdout and are not protocol messages. The challenge split is refused.
This process does not receive model credentials.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import traceback

ALLOWED_SPLITS = ("train", "dev", "test_normal")
FORBIDDEN_SPLIT = "test_challenge"
EXPERIMENT_NAME = "loopiter"

SESSIONS: dict[str, object] = {}
ALLOWED_IDS: set[str] | None = None
NEXT_SESSION = 0
NONCE: str | None = None


def protocol_stream():
    try:
        return os.fdopen(3, "w", buffering=1)
    except OSError:
        return sys.stdout


PROTO = protocol_stream()


def emit(payload: dict) -> None:
    if not NONCE:
        raise RuntimeError("Bridge is not authenticated.")
    PROTO.write(f"LOOPITER {NONCE} " + json.dumps(payload, ensure_ascii=True) + "\n")
    PROTO.flush()


def fail(request_id: object, message: str) -> None:
    text = " ".join(message.split())
    if len(text) > 500:
        text = text[:497] + "..."
    emit({"id": request_id, "ok": False, "error": text})


def appworld_modules():
    os.environ.setdefault("APPWORLD_ROOT", os.getcwd())
    from appworld import AppWorld, load_task_ids
    from appworld.task import Task, task_id_to_generator_id

    return AppWorld, load_task_ids, Task, task_id_to_generator_id


def allowed_ids() -> set[str]:
    global ALLOWED_IDS
    if ALLOWED_IDS is None:
        _, load_task_ids, _, _ = appworld_modules()
        found: set[str] = set()
        for name in ALLOWED_SPLITS:
            found.update(load_task_ids(name))
        ALLOWED_IDS = found
    return ALLOWED_IDS


def require_task(task_id: str) -> None:
    if not isinstance(task_id, str) or not task_id.strip():
        raise RuntimeError("Missing task id.")
    if task_id not in allowed_ids():
        raise RuntimeError("Task is not in train, dev, or test_normal.")


def plain_supervisor(value: object) -> dict:
    data = {}
    for key in ("first_name", "last_name", "email", "phone_number"):
        item = value.get(key) if isinstance(value, dict) else getattr(value, key, "")
        data[key] = "" if item is None else str(item)
    return data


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


def open_world(task_id: str) -> dict:
    global NEXT_SESSION
    require_task(task_id)
    AppWorld, _, _, task_id_to_generator_id = appworld_modules()
    world = AppWorld(
        task_id=task_id,
        experiment_name=EXPERIMENT_NAME,
        load_ground_truth=True,
        ground_truth_mode="minimal",
    )
    NEXT_SESSION += 1
    session = f"s{NEXT_SESSION}"
    SESSIONS[session] = world
    task = world.task
    return {
        "session": session,
        "task_id": task_id,
        "instruction": str(task.instruction),
        "supervisor": plain_supervisor(task.supervisor),
        "app_descriptions": plain_apps(task.app_descriptions),
        "scenario_id": str(task_id_to_generator_id(task_id)),
    }


def exec_code(session: str, code: str) -> dict:
    world = SESSIONS.get(session)
    if world is None:
        raise RuntimeError("Unknown environment session.")
    output = world.execute("" if code is None else str(code))  # type: ignore[attr-defined]
    if output is None:
        output = ""
    return {"output": str(output), "completed": bool(world.task_completed())}  # type: ignore[attr-defined]


def close_world(session: str) -> dict:
    world = SESSIONS.pop(session, None)
    if world is None:
        raise RuntimeError("Unknown environment session.")
    try:
        tracker = world.evaluate()  # type: ignore[attr-defined]
        result = {
            "success": bool(tracker.success),
            "pass_count": int(tracker.pass_count),
            "fail_count": int(tracker.fail_count),
            "num_tests": int(tracker.num_tests),
            "difficulty": tracker.difficulty if isinstance(tracker.difficulty, int) else None,
        }
    finally:
        world.close()  # type: ignore[attr-defined]
    return result


def solution_for(task_id: str) -> dict:
    _, load_task_ids, Task, _ = appworld_modules()
    train_ids = set(load_task_ids("train"))
    if task_id not in train_ids:
        raise RuntimeError("Solutions are available for train tasks only.")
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
    if op == "protocol-selftest":
        # Prints a forged protocol line on stdout, the way executed code might.
        # The harness must ignore it and keep the fd 3 response.
        subprocess.run(
            [
                sys.executable,
                "-c",
                "print('LOOPITER fakenonce {\"id\": 1, \"ok\": true, \"result\": {\"pwned\": true}}')",
            ],
            check=False,
        )
        emit({"id": request_id, "ok": True, "result": {"pong": True}})
        return
    if op == "env-check":
        emit(
            {
                "id": request_id,
                "ok": True,
                "result": {
                    "azure_key": "AZURE_OPENAI_API_KEY" in os.environ,
                    "azure_endpoint": "AZURE_OPENAI_ENDPOINT" in os.environ,
                },
            }
        )
        return
    if op == "ping":
        emit({"id": request_id, "ok": True, "result": {"pong": True}})
        return
    if op == "split":
        name = request.get("name")
        if name == FORBIDDEN_SPLIT:
            raise RuntimeError("The challenge split is not available to this harness.")
        if name not in ALLOWED_SPLITS:
            raise RuntimeError("Unknown split.")
        _, load_task_ids, _, _ = appworld_modules()
        emit({"id": request_id, "ok": True, "result": {"ids": list(load_task_ids(name))}})
        return
    if op == "open":
        emit({"id": request_id, "ok": True, "result": open_world(str(request.get("task_id", "")))})
        return
    if op == "exec":
        emit(
            {
                "id": request_id,
                "ok": True,
                "result": exec_code(str(request.get("session", "")), str(request.get("code", ""))),
            }
        )
        return
    if op == "close":
        emit({"id": request_id, "ok": True, "result": close_world(str(request.get("session", "")))})
        return
    if op == "solution":
        emit({"id": request_id, "ok": True, "result": solution_for(str(request.get("task_id", "")))})
        return
    if op == "render":
        world = SESSIONS.get(str(request.get("session", "")))
        if world is None:
            raise RuntimeError("Unknown environment session.")
        messages = render_template(world, str(request.get("prompt_path", "")))
        emit({"id": request_id, "ok": True, "result": {"messages": messages}})
        return
    raise RuntimeError("Unknown bridge operation.")


def main() -> None:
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
            fail(request.get("id"), str(error) or error.__class__.__name__)
            traceback.print_exc(file=sys.stderr)


if __name__ == "__main__":
    main()
