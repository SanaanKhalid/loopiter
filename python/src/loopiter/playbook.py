"""Structured playbook bullets and a deterministic curator merge.

The curator prompt asks for ADD only. The merge still applies EDIT and
REMOVE when a caller sends them. Dedup compares normalized text.
There is no embedding model in the SDK.
Playbook JSON uses the same keys in both SDKs.
"""

from __future__ import annotations

import json
import re
import unicodedata
from importlib.resources import files
from typing import Any

from . import _validation as v

PLAYBOOK_VERSION = 1
DEFAULT_MAX_REMOVAL_FRACTION = 0.5
SECTION_MAX_CODE_POINTS = 80
# Bullets one curator update may add. Further ADD operations are ignored.
DEFAULT_MAX_ADDS = 8
# A lesson longer than this is dropped by the curator lint.
DEFAULT_BULLET_WORDS = 40
# Drop a bullet when harmful - helpful is at least this value.
# The default drops a bullet only when harmful exceeds helpful.
DEFAULT_PRUNE_MARGIN = 1
_DEFAULT_MAX_OPERATIONS = 128
_DEFAULT_MAX_TEXT_LENGTH = 4_000
_MAX_JSON_DEPTH = 32
_MAX_COUNTER = 2**53 - 1
_ID_RE = re.compile(r"^b-(\d+)$")
# Same set as Node, including U+0085, U+FEFF, and U+001C through U+001F.
_SPACE = frozenset(
    "\t\n\v\f\r \u001c\u001d\u001e\u001f\u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)

CURATOR_SYSTEM_PROMPT = (
    "You are the curator. Return only a JSON object with an operations array. "
    "Do not return the playbook and do not rewrite it. "
    'Each operation is ADD: {"type":"ADD","section":"...","text":"..."}. '
    "Add a lesson only when the playbook does not already state it. "
    "Each lesson is a general, behavioral, reusable rule of at most 40 words. "
    "Name the section by the app, API, or skill area, never by a task id. "
    "Ground truth, private data, and test details will not exist when the playbook is used, "
    "so a lesson must be something the agent can follow from what it sees. "
    "Do not copy ids or amounts from a trace. "
    "Do not tell the agent to add or write tests. "
    "Do not tell the agent to withhold or skip a final answer. "
    "Examples: "
    '{"type":"ADD","section":"lists","text":"Page through list endpoints until a page comes back empty."} '
    '{"type":"ADD","section":"auth","text":"Read account credentials from the supervisor app before calling other apps."} '
    '{"type":"ADD","section":"finish","text":"Call complete_task after the requested change is done."}'
)

CURATOR_ANCHORED_SYSTEM_PROMPT = "You are the curator. Return only a JSON object with an operations array. Each addition has type ADD and string fields section and text. Zero additions are fine. Use at most 40 words per lesson. Name a public app.api from the supplied list in the text. Describe an observable trigger and an action grounded in the trajectory. Omit evaluator vocabulary, literal task data, generic advice and instructions to withhold an answer."

EVALUATOR_TOKENS = tuple(
    json.loads(files(__package__).joinpath("evaluator_tokens.json").read_text("utf-8"))
)

_TASK_LABEL = re.compile(r"\btask\s+[0-9a-f]{5,}\b", re.IGNORECASE)
_TASK_SUFFIX = re.compile(r"\b[0-9a-f]{5,}_[0-9]+\b", re.IGNORECASE)
_MIXED_HEX = re.compile(r"\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{6,}\b", re.IGNORECASE)
_EVALUATOR_WORDING = re.compile(
    r"private_data|ground[\s-]?truth|expected\s+(?:output|answer|null|result|value)"
    r"|\bevaluator\b|\boracle\b|gold\s+(?:label|answer|output)",
    re.IGNORECASE,
)
_TRACE_LITERAL = re.compile(
    r"\$\s?\d|\b\d{7,}\b"
    r"|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"
    r"|\b(?:usd|eur|gbp)\s*\d",
    re.IGNORECASE,
)
_NOT_ACTIONABLE = re.compile(
    r"\b(?:add|write|create)\s+(?:a\s+|the\s+|some\s+)?(?:unit\s+)?tests?\b|\bunit\s+tests?\b",
    re.IGNORECASE,
)
_ANSWER_GATING = re.compile(
    r"only\s+pass\s+an\s+answer|\bwithhold\b|skip\s+passing"
    r"|(?:do not|don't|never)\s+(?:pass|submit|give)\s+(?:a\s+|an\s+)?(?:final\s+)?answer"
    r"|(?:do not|don't|never)\s+(?:call|use)\s+complete_task"
    r"|only\s+(?:pass|call|submit)[\s\S]{0,80}complete_task\s+when"
    r"|complete_task\s+when\s+the\s+task\s+expects"
    r"|unless\s+the\s+task\s+expects|only\s+when\s+the\s+task\s+expects"
    r"|skip\s+(?:the\s+)?(?:final\s+answer|complete_task)",
    re.IGNORECASE,
)


def task_id_like(value: str) -> bool:
    return bool(_TASK_LABEL.search(value) or _TASK_SUFFIX.search(value) or _MIXED_HEX.search(value))


def is_answer_gating(text: str) -> bool:
    """True when the bullet tells the agent to withhold or skip a final answer."""
    return _ANSWER_GATING.search(text) is not None


def lint_playbook_bullet(section: str, text: str) -> str | None:
    """Reason a new bullet should be dropped, or None when it can be kept."""
    if task_id_like(section):
        return "task_section"
    if task_id_like(text):
        return "task_id"
    if _EVALUATOR_WORDING.search(text):
        return "evaluator_wording"
    if _TRACE_LITERAL.search(text):
        return "trace_literal"
    if _NOT_ACTIONABLE.search(text):
        return "not_actionable"
    if is_answer_gating(text):
        return "answer_gating"
    words = [word for word in text.strip().split() if word]
    if len(words) > DEFAULT_BULLET_WORDS:
        return "word_limit"
    return None


def _parse_citations(normalized: str, api_names: list[str]) -> tuple[set[str], list[str]]:
    known = {name.lower() for name in api_names}
    apps = {name.partition(".")[0] for name in known}
    anchors = [
        name
        for prefix, name, app in re.findall(
            r"(?<![\w.])(apis\.)?(([a-z_]\w*)\.[a-z_]\w*)(?!\w|\.\w)", normalized, re.ASCII
        )
        if prefix or app in apps
    ]
    return known, anchors


def scope_from_citations(text: str, context: dict[str, Any]) -> list[str]:
    """Return known app.api citations in first-mention order, without the apis. prefix."""
    known, anchors = _parse_citations(normalize_bullet_text(text), context["apiNames"])
    return list(dict.fromkeys(name for name in anchors if name in known))


def lint_anchored_bullet(section: str, text: str, context: dict[str, Any]) -> str | None:
    normalized = normalize_bullet_text(text)
    standard = lint_playbook_bullet(section, normalized)
    if re.search("|".join(EVALUATOR_TOKENS), section + " " + normalized, re.I | re.ASCII):
        return "evaluator_token"
    if standard:
        return standard
    if normalized in _COPIED_EXAMPLES:
        return "copied_example"
    if re.search(
        r"\b(?:retr(?:y|ies|ying)|back[ -]?off|jitter|timeouts?|logging|exponential(?:ly)?|sensible defaults?)\b",
        normalized,
        re.ASCII,
    ):
        return "generic_advice"
    known, anchors = _parse_citations(normalized, context["apiNames"])
    if not anchors:
        return "no_api_anchor"
    if any(anchor not in known for anchor in anchors):
        return "unknown_api"
    if not re.search(r"\b(?:when|if|after|before|until|whenever|once)\s+\w", normalized, re.ASCII):
        return "no_trigger"
    return None


def prune_playbook(playbook: dict[str, Any], margin: int | None = None) -> dict[str, Any]:
    """Drop bullets whose harmful count exceeds the helpful count by ``margin``.

    The default margin is 1, so a tie is kept.
    """
    limit = DEFAULT_PRUNE_MARGIN if margin is None else margin
    _assert_limit(limit, "prune margin")
    kept: list[dict[str, Any]] = []
    pruned: list[dict[str, Any]] = []
    for bullet in playbook["bullets"]:
        if bullet["harmful"] - bullet["helpful"] >= limit:
            pruned.append(_clone_bullet(bullet))
        else:
            kept.append(_clone_bullet(bullet))
    return {
        "playbook": {"version": PLAYBOOK_VERSION, "nextId": playbook["nextId"], "bullets": kept},
        "pruned": pruned,
    }


def empty_playbook() -> dict[str, Any]:
    return {"version": PLAYBOOK_VERSION, "nextId": 1, "bullets": []}


def _trim(text: str) -> str:
    start = 0
    end = len(text)
    while start < end and text[start] in _SPACE:
        start += 1
    while end > start and text[end - 1] in _SPACE:
        end -= 1
    return text[start:end]


def normalize_bullet_text(text: str) -> str:
    out: list[str] = []
    gap = False
    started = False
    for character in unicodedata.normalize("NFC", text):
        if character in _SPACE:
            if started:
                gap = True
            continue
        if gap:
            out.append(" ")
            gap = False
        out.append(character)
        started = True
    return "".join(out).lower()


def bullet_texts(bullets: list[dict[str, Any]]) -> list[str]:
    return [bullet["text"] for bullet in bullets]


def _normalize_scope(keys: list[str]) -> list[str]:
    return list(dict.fromkeys(key for key in map(_trim, keys) if key))


def _scope_field(keys: list[str] | None) -> dict[str, list[str]]:
    scope = _normalize_scope(keys) if keys else []
    return {"scope": scope} if scope else {}


def _clone_bullet(bullet: dict[str, Any]) -> dict[str, Any]:
    copy = dict(bullet)
    if "scope" in copy:
        copy.update(_scope_field(copy.pop("scope")))
    return copy


def bullets_for(playbook: dict[str, Any] | list[dict[str, Any]], key: str) -> list[dict[str, Any]]:
    """Exact keys first, then dotted wildcards, then '*'. Keep input order within a group."""
    bullets = playbook["bullets"] if isinstance(playbook, dict) else playbook
    exact, prefix, universal = [], [], []
    for bullet in bullets:
        if not bullet.get("scope"):
            continue
        scope = _normalize_scope(bullet["scope"])
        if key in scope:
            exact.append(bullet)
        elif any(pattern.endswith(".*") and key.startswith(pattern[:-1]) for pattern in scope):
            prefix.append(bullet)
        elif "*" in scope:
            universal.append(bullet)
    return exact + prefix + universal


def format_scoped_notes(bullets: list[dict[str, Any]], *, max_count: int | None = None) -> str:
    """Render the first max_count notes in input order, or an empty string."""
    if max_count is not None:
        _assert_limit(max_count, "max count")
    lines = [f"- [{bullet['id']}] {bullet['text']}" for bullet in bullets[:max_count]]
    return "\n".join(["Notes for this API:", *lines]) if lines else ""


_COPIED_EXAMPLES = {
    normalize_bullet_text(text)
    for text in re.findall(r'"text":"([^"]+)"', CURATOR_SYSTEM_PROMPT.split("Examples: ")[1])
}


def curator_user_prompt(playbook: dict[str, Any], lessons: str) -> str:
    shown = [
        {
            "id": bullet["id"],
            "section": bullet["section"],
            "text": bullet["text"],
            "helpful": bullet["helpful"],
            "harmful": bullet["harmful"],
            **_scope_field(bullet.get("scope")),
        }
        for bullet in playbook["bullets"]
    ]
    return f"Current playbook:\n{_dumps(shown)}\n\nLessons:\n{lessons}"


def serialize_playbook(playbook: dict[str, Any]) -> str:
    payload = {
        "version": PLAYBOOK_VERSION,
        "nextId": playbook["nextId"],
        "bullets": [
            {
                "id": bullet["id"],
                "section": bullet["section"],
                "text": bullet["text"],
                "helpful": bullet["helpful"],
                "harmful": bullet["harmful"],
                "seeded": bullet["seeded"],
                **_scope_field(bullet.get("scope")),
            }
            for bullet in playbook["bullets"]
        ],
    }
    return _dumps(payload)


def _dumps(value: Any) -> str:
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return "".join(
        f"\\u{ord(character):04x}" if 0xD800 <= ord(character) <= 0xDFFF else character
        for character in text
    )


def code_point_length(value: str) -> int:
    return len(value)


def fit_playbook(
    playbook: dict[str, Any],
    max_code_points: int,
    baseline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if (
        type(max_code_points) is not int
        or isinstance(max_code_points, bool)
        or max_code_points < 0
        or max_code_points > _MAX_COUNTER
    ):
        v.fail("invalid_input", "Invalid playbook length.")
    current = _clone(playbook)
    while code_point_length(serialize_playbook(current)) > max_code_points and current["bullets"]:
        current = {**current, "bullets": current["bullets"][:-1]}
    if code_point_length(serialize_playbook(current)) > max_code_points:
        current = {"version": PLAYBOOK_VERSION, "nextId": playbook["nextId"], "bullets": []}
    if baseline is not None and _same_bullets(current["bullets"], baseline["bullets"]):
        return _clone(baseline)
    return current


def load_playbook(value: Any, options: dict[str, Any] | None = None) -> dict[str, Any]:
    parsed = _parse_json_text(value) if type(value) is str else value
    return _interpret(parsed, options)


def merge_playbook(
    playbook: dict[str, Any],
    operations: list[Any],
    max_removal_fraction: float | None = None,
    *,
    max_operations: int | None = None,
    max_text_length: int | None = None,
    max_adds: int | None = None,
    adds_only: bool = False,
    profile: str = "default",
    api_names: list[str] | None = None,
) -> dict[str, Any]:
    fraction = (
        DEFAULT_MAX_REMOVAL_FRACTION if max_removal_fraction is None else max_removal_fraction
    )
    operation_limit = _DEFAULT_MAX_OPERATIONS if max_operations is None else max_operations
    text_limit = _DEFAULT_MAX_TEXT_LENGTH if max_text_length is None else max_text_length
    add_limit = DEFAULT_MAX_ADDS if max_adds is None else max_adds
    _assert_fraction(fraction)
    _assert_limit(operation_limit, "max operations")
    _assert_limit(text_limit, "max text length")
    _assert_limit(add_limit, "max adds")
    if type(adds_only) is not bool:
        v.fail("invalid_input", "adds_only must be a boolean.")
    source = _clone(playbook)
    bullets = [dict(bullet) for bullet in source["bullets"]]
    next_id = source["nextId"]
    ignored: list[dict[str, Any]] = []
    dropped: list[dict[str, Any]] = []
    applied = 0
    added = 0
    incumbent_ids = {bullet["id"] for bullet in source["bullets"]}
    removed_ids: set[str] = set()

    for index, raw in enumerate(operations):
        if index >= operation_limit:
            ignored.append({"index": index, "reason": "too_many"})
            break
        parsed = _parse_operation(raw)
        if not parsed["ok"]:
            ignored.append({"index": index, "reason": parsed["reason"]})
            continue
        operation = parsed["operation"]
        if adds_only and operation["type"] != "ADD":
            ignored.append({"index": index, "reason": "not_add"})
            continue
        if "text" in operation and code_point_length(operation["text"]) > text_limit:
            ignored.append({"index": index, "reason": "too_long"})
            continue
        if operation["type"] == "ADD":
            if added >= add_limit:
                ignored.append({"index": index, "reason": "add_cap"})
                continue
            lint = (
                lint_anchored_bullet(
                    operation["section"], operation["text"], {"apiNames": api_names or []}
                )
                if profile == "appworld-anchored"
                else lint_playbook_bullet(operation["section"], operation["text"])
            )
            if lint:
                ignored.append({"index": index, "reason": lint})
                dropped.append(
                    {
                        "index": index,
                        "section": operation["section"],
                        "text": operation["text"],
                        "reason": lint,
                    }
                )
                continue
            key = normalize_bullet_text(operation["text"])
            if key in _text_owners(bullets):
                ignored.append({"index": index, "reason": "duplicate"})
                continue
            allocated = _allocate_id(next_id, bullets)
            next_id = allocated["nextId"]
            bullets.append(
                {
                    "id": allocated["id"],
                    "section": operation["section"],
                    "text": operation["text"],
                    "helpful": 0,
                    "harmful": 0,
                    "seeded": False,
                    **({"scope": operation["scope"]} if operation.get("scope") else {}),
                }
            )
            applied += 1
            added += 1
            continue
        if operation["type"] == "EDIT":
            bullet = next((item for item in bullets if item["id"] == operation["id"]), None)
            if bullet is None:
                ignored.append({"index": index, "reason": "unknown_id"})
                continue
            text = operation.get("text", bullet["text"])
            key = normalize_bullet_text(text)
            if profile == "appworld-anchored":
                section = operation.get("section", bullet["section"])
                reason = lint_anchored_bullet(section, text, {"apiNames": api_names or []})
                if reason:
                    ignored.append({"index": index, "reason": reason})
                    dropped.append(
                        {
                            "index": index,
                            "section": section,
                            "text": text,
                            "reason": reason,
                        }
                    )
                    continue
            owner = _text_owners(bullets).get(key)
            if owner is not None and owner != bullet["id"]:
                ignored.append({"index": index, "reason": "duplicate"})
                continue
            bullet["text"] = text
            if "section" in operation:
                bullet["section"] = operation["section"]
            if operation.get("scope"):
                bullet["scope"] = operation["scope"]
            elif "scope" in operation:
                bullet.pop("scope", None)
            applied += 1
            continue
        at = next((i for i, item in enumerate(bullets) if item["id"] == operation["id"]), -1)
        if at < 0:
            ignored.append({"index": index, "reason": "unknown_id"})
            continue
        removed = bullets.pop(at)
        if removed["id"] in incumbent_ids:
            removed_ids.add(removed["id"])
        applied += 1

    removed = len(removed_ids)
    share = 0 if not source["bullets"] else removed / len(source["bullets"])
    if share > fraction:
        return {
            "playbook": source,
            "applied": 0,
            "removed": removed,
            "rejected": True,
            "rejectReason": "max_removal",
            "ignored": ignored,
            "dropped": dropped,
        }
    return {
        "playbook": {"version": PLAYBOOK_VERSION, "nextId": next_id, "bullets": bullets},
        "applied": applied,
        "removed": removed,
        "rejected": False,
        "rejectReason": None,
        "ignored": ignored,
        "dropped": dropped,
    }


def apply_curator_text(
    playbook: dict[str, Any],
    text: str,
    max_removal_fraction: float | None = None,
    *,
    max_operations: int | None = None,
    max_text_length: int | None = None,
    max_adds: int | None = None,
    adds_only: bool = False,
    profile: str = "default",
    api_names: list[str] | None = None,
) -> dict[str, Any]:
    try:
        operations = _operations_from_text(text)
    except (v.LoopiterError, json.JSONDecodeError, RecursionError, TypeError, ValueError):
        operations = None
    if operations is None:
        return {
            "playbook": _clone(playbook),
            "applied": 0,
            "removed": 0,
            "rejected": False,
            "rejectReason": None,
            "ignored": [{"index": -1, "reason": "malformed_response"}],
            "dropped": [],
        }
    return merge_playbook(
        playbook,
        operations,
        max_removal_fraction,
        max_operations=max_operations,
        max_text_length=max_text_length,
        max_adds=max_adds,
        adds_only=adds_only,
        profile=profile,
        api_names=api_names,
    )


def record_bullet_feedback(playbook: dict[str, Any], marks: list[Any]) -> dict[str, Any]:
    nxt = _clone(playbook)
    ignored: list[dict[str, Any]] = []
    for index, raw in enumerate(marks):
        mark = _parse_feedback(raw)
        if mark is None:
            ignored.append({"index": index, "reason": "malformed"})
            continue
        bullet = next((item for item in nxt["bullets"] if item["id"] == mark["id"]), None)
        if bullet is None:
            ignored.append({"index": index, "reason": "unknown_id"})
            continue
        helpful = (
            bullet["helpful"] if "helpful" not in mark else bullet["helpful"] + mark["helpful"]
        )
        harmful = (
            bullet["harmful"] if "harmful" not in mark else bullet["harmful"] + mark["harmful"]
        )
        if helpful > _MAX_COUNTER or harmful > _MAX_COUNTER:
            ignored.append({"index": index, "reason": "malformed"})
            continue
        bullet["helpful"] = helpful
        bullet["harmful"] = harmful
    return {"playbook": nxt, "ignored": ignored}


def _clone(playbook: dict[str, Any]) -> dict[str, Any]:
    return {
        "version": PLAYBOOK_VERSION,
        "nextId": playbook["nextId"],
        "bullets": [_clone_bullet(bullet) for bullet in playbook["bullets"]],
    }


def _same_bullets(left: list[dict[str, Any]], right: list[dict[str, Any]]) -> bool:
    if len(left) != len(right):
        return False
    fields = ("id", "section", "text", "helpful", "harmful", "seeded")
    return all(
        _scope_field(a.get("scope")) == _scope_field(b.get("scope"))
        and all(a[field] == b[field] for field in fields)
        for a, b in zip(left, right, strict=True)
    )


def _assert_limit(value: Any, name: str) -> None:
    if type(value) is not int or isinstance(value, bool) or value < 0 or value > _MAX_COUNTER:
        v.fail("invalid_input", f"Invalid {name}.")


def _assert_fraction(fraction: Any) -> None:
    if isinstance(fraction, bool) or type(fraction) not in (int, float):
        v.fail("invalid_input", "Invalid max removal fraction.")
    if fraction != fraction or fraction < 0 or fraction > 1:
        v.fail("invalid_input", "Invalid max removal fraction.")


def _text_owners(bullets: list[dict[str, Any]]) -> dict[str, str]:
    return {normalize_bullet_text(bullet["text"]): bullet["id"] for bullet in bullets}


def _format_id(value: int) -> str:
    return f"b-{value:05d}"


def _allocate_id(next_id: int, bullets: list[dict[str, Any]]) -> dict[str, int | str]:
    taken = {bullet["id"] for bullet in bullets}
    cursor = next_id if type(next_id) is int and next_id >= 1 else 1
    identifier = _format_id(cursor)
    while identifier in taken:
        cursor += 1
        identifier = _format_id(cursor)
    return {"id": identifier, "nextId": cursor + 1}


def _is_string_list(value: Any) -> bool:
    return isinstance(value, list) and all(type(key) is str for key in value)


def _parse_operation(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {"ok": False, "reason": "malformed"}
    kind = value.get("type")
    fields = {}
    if kind in ("ADD", "EDIT") and "scope" in value:
        if not _is_string_list(value["scope"]):
            return {"ok": False, "reason": "malformed"}
        fields["scope"] = _normalize_scope(value["scope"])
    if kind == "ADD":
        section = _section_of(value.get("section"))
        text = _text_of(value.get("text"))
        if not section or not text:
            return {"ok": False, "reason": "malformed"}
        return {
            "ok": True,
            "operation": {"type": "ADD", "section": section, "text": text, **fields},
        }
    if kind == "EDIT":
        identifier = _id_of(value.get("id"))
        if not identifier:
            return {"ok": False, "reason": "malformed"}
        operation: dict[str, Any] = {"type": "EDIT", "id": identifier, **fields}
        if "text" in value or "scope" not in operation:
            text = _text_of(value.get("text"))
            if not text:
                return {"ok": False, "reason": "malformed"}
            operation["text"] = text
        if "section" in value:
            section = _section_of(value.get("section"))
            if not section:
                return {"ok": False, "reason": "malformed"}
            operation["section"] = section
        return {"ok": True, "operation": operation}
    if kind == "REMOVE":
        identifier = _id_of(value.get("id"))
        if not identifier:
            return {"ok": False, "reason": "malformed"}
        return {"ok": True, "operation": {"type": "REMOVE", "id": identifier}}
    return {"ok": False, "reason": "malformed"}


def _parse_feedback(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    identifier = _id_of(value.get("id"))
    if not identifier:
        return None
    mark: dict[str, Any] = {"id": identifier}
    if "helpful" in value:
        helpful = _counter_delta(value.get("helpful"))
        if helpful is None:
            return None
        mark["helpful"] = helpful
    if "harmful" in value:
        harmful = _counter_delta(value.get("harmful"))
        if harmful is None:
            return None
        mark["harmful"] = harmful
    if "helpful" not in mark and "harmful" not in mark:
        return None
    return mark


def _section_of(value: Any) -> str | None:
    if type(value) is not str:
        return None
    section = _trim(value)
    if not section or "\0" in section or len(section) > SECTION_MAX_CODE_POINTS:
        return None
    return section


def _text_of(value: Any) -> str | None:
    if type(value) is not str:
        return None
    text = _trim(value)
    if not text or "\0" in text:
        return None
    return text


def _id_of(value: Any) -> str | None:
    if type(value) is not str:
        return None
    identifier = _trim(value)
    if not identifier or "\0" in identifier:
        return None
    return identifier


def _counter_delta(value: Any) -> int | None:
    number = _whole(value)
    if number is None or number < 0 or number > _MAX_COUNTER:
        return None
    return number


def _operations_from_text(text: str) -> list[Any] | None:
    parsed = _parse_json_text(text)
    if isinstance(parsed, list):
        return parsed
    if not isinstance(parsed, dict) or not isinstance(parsed.get("operations"), list):
        return None
    return parsed["operations"]


def _parse_json_text(text: str) -> Any:
    start_object = text.find("{")
    start_array = text.find("[")
    start = -1
    end = -1
    if start_object >= 0 and (start_array < 0 or start_object < start_array):
        start = start_object
        end = text.rfind("}")
    elif start_array >= 0:
        start = start_array
        end = text.rfind("]")
    if start < 0 or end < start:
        v.fail("invalid_playbook", "Playbook text is not JSON.")
    slice_ = text[start : end + 1]
    if _json_depth(slice_) > _MAX_JSON_DEPTH:
        v.fail("invalid_playbook", "Playbook JSON is too deep.")
    try:
        return json.loads(slice_, parse_constant=_reject_non_finite)
    except (json.JSONDecodeError, ValueError):
        v.fail("invalid_playbook", "Playbook text is not JSON.")


def _reject_non_finite(_token: str) -> None:
    raise ValueError("non-finite number")


def _json_depth(text: str) -> int:
    depth = 0
    maximum = 0
    in_string = False
    escape = False
    for character in text:
        if in_string:
            if escape:
                escape = False
                continue
            if character == "\\":
                escape = True
                continue
            if character == '"':
                in_string = False
            continue
        if character == '"':
            in_string = True
            continue
        if character in "{[":
            depth += 1
            maximum = max(maximum, depth)
            if maximum > _MAX_JSON_DEPTH:
                return maximum
        elif character in "}]" and depth > 0:
            depth -= 1
    return maximum


def _interpret(value: Any, options: dict[str, Any] | None) -> dict[str, Any]:
    if isinstance(value, list):
        return _from_list(value, options)
    if not isinstance(value, dict):
        v.fail("invalid_playbook", "Playbook is not an object.")
    keys = list(value.keys())
    if keys == ["bullets"]:
        return _interpret_bullets_field(value["bullets"], options)
    allowed = {"version", "nextId", "bullets"}
    if any(key not in allowed for key in keys) or "bullets" not in value:
        v.fail("invalid_playbook", "Playbook has an unknown field.")
    if "version" in value and value["version"] != PLAYBOOK_VERSION:
        v.fail("invalid_playbook", "Unsupported playbook version.")
    if not isinstance(value["bullets"], list):
        v.fail("invalid_playbook", "Playbook bullets are not a list.")
    return _from_list(value["bullets"], options, value.get("nextId", _MISSING))


def _interpret_bullets_field(value: Any, options: dict[str, Any] | None) -> dict[str, Any]:
    if type(value) is str:
        return _interpret(_parse_json_text(value), options)
    if not isinstance(value, list):
        v.fail("invalid_playbook", "Playbook bullets are not a list.")
    return _from_list(value, options)


_MISSING = object()


def _from_list(
    items: list[Any], options: dict[str, Any] | None, next_id: Any = _MISSING
) -> dict[str, Any]:
    if all(type(item) is str for item in items):
        return _migrate_strings(items, options, next_id)
    if any(type(item) is str for item in items):
        v.fail("invalid_playbook", "Playbook mixes strings and bullets.")
    bullets = [_structured_bullet(item) for item in items]
    seen: set[str] = set()
    for bullet in bullets:
        if bullet["id"] in seen:
            v.fail("invalid_playbook", "Playbook bullet id is duplicated.")
        seen.add(bullet["id"])
    return {
        "version": PLAYBOOK_VERSION,
        "nextId": _reconcile_next_id(bullets, next_id),
        "bullets": bullets,
    }


def _migrate_strings(
    items: list[Any], options: dict[str, Any] | None, next_id: Any
) -> dict[str, Any]:
    raw_section = "general" if options is None or "section" not in options else options["section"]
    section = _section_of(raw_section)
    if not section:
        v.fail("invalid_input", "Invalid playbook section.")
    seeded = bool(options and options.get("seeded") is True)
    bullets: list[dict[str, Any]] = []
    for item in items:
        text = _text_of(item)
        if not text:
            continue
        bullets.append(
            {
                "id": _format_id(len(bullets) + 1),
                "section": section,
                "text": text,
                "helpful": 0,
                "harmful": 0,
                "seeded": seeded,
            }
        )
    return {
        "version": PLAYBOOK_VERSION,
        "nextId": _reconcile_next_id(bullets, next_id),
        "bullets": bullets,
    }


def _structured_bullet(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        v.fail("invalid_playbook", "Playbook bullet is not an object.")
    allowed = {"id", "section", "text", "helpful", "harmful", "seeded", "scope"}
    if any(key not in allowed for key in value):
        v.fail("invalid_playbook", "Playbook bullet has an unknown field.")
    identifier = _id_of(value.get("id"))
    section = _section_of(value.get("section"))
    text = _text_of(value.get("text"))
    helpful = _counter_of(value.get("helpful"))
    harmful = _counter_of(value.get("harmful"))
    if not identifier or not section or not text or helpful is None or harmful is None:
        v.fail("invalid_playbook", "Playbook bullet is incomplete.")
    if "seeded" in value and type(value["seeded"]) is not bool:
        v.fail("invalid_playbook", "Playbook bullet seed flag is invalid.")
    scope = value.get("scope", [])
    if not _is_string_list(scope) or any(not _trim(key) for key in scope):
        v.fail("invalid_playbook", "Playbook bullet scope is invalid.")
    return {
        "id": identifier,
        "section": section,
        "text": text,
        "helpful": helpful,
        "harmful": harmful,
        "seeded": value.get("seeded") is True,
        **_scope_field(scope),
    }


def _whole(value: Any) -> int | None:
    if type(value) is bool:
        return None
    if type(value) is int:
        return value
    if type(value) is float and value.is_integer():
        return int(value)
    return None


def _counter_of(value: Any) -> int | None:
    number = _whole(value)
    if number is None or number < 0 or number > _MAX_COUNTER:
        return None
    return number


def _reconcile_next_id(bullets: list[dict[str, Any]], next_id: Any) -> int:
    cursor = 1
    if next_id is not _MISSING:
        number = _whole(next_id)
        if number is None or number < 1 or number > _MAX_COUNTER:
            v.fail("invalid_playbook", "Invalid playbook next id.")
        cursor = number
    for bullet in bullets:
        match = _ID_RE.match(bullet["id"])
        if not match:
            continue
        parsed = int(match.group(1))
        if parsed <= _MAX_COUNTER:
            cursor = max(cursor, parsed + 1)
    taken = {bullet["id"] for bullet in bullets}
    while _format_id(cursor) in taken:
        cursor += 1
    return cursor
