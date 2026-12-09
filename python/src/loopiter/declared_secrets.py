"""Declared-secret spellings shared by rejection summaries.

The AppWorld bridge keeps a stdlib copy of the same rules. A value shorter than
4 code points is left alone. One newline between characters is matched by the
pattern, not by listing split positions. A doubled newline at one position is not.
"""

from __future__ import annotations

import base64
import json
import os
import re
from functools import lru_cache
from urllib.parse import quote

_MIN_DECLARED_SECRET = 4
_SHAPED = (
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z])"),
    re.compile(
        r"(?<!(?<!\\)[A-Za-z])sk-[A-Za-z0-9._~+/-]{8,}|(?<=\\u[0-9a-fA-F]{4})sk-[A-Za-z0-9._~+/-]{8,}"
    ),
)
_MARKERS = ("[redacted]", "[REDACTED]")


def _percent_lower(encoded: str) -> str:
    return re.sub(r"%[0-9A-F]{2}", lambda match: match.group(0).lower(), encoded)


def harness_secret_values(environment=None) -> list[str]:
    """Provider keys the rejection excerpts use when the caller does not pass a secret list."""
    environment = os.environ if environment is None else environment
    values = []
    for key in ("AZURE_OPENAI_API_KEY", "OPENAI_API_KEY"):
        item = environment.get(key)
        if isinstance(item, str) and len(item) >= 4:
            values.append(item)
    return values


def append_secrets(base, extra) -> list[str]:
    """Keep earlier secrets, then add new ones. Values shorter than 4 characters are left out."""
    seen: set[str] = set()
    found: list[str] = []
    for item in [*base, *(extra or ())]:
        if isinstance(item, str) and len(item) >= 4 and item not in seen:
            seen.add(item)
            found.append(item)
    return found


def rejection_secret_list(task_credentials=None, environment=None) -> list[str]:
    """Harness keys plus task credentials. This is the rejection-excerpt default."""
    return append_secrets(harness_secret_values(environment), task_credentials)


def secret_spellings(secret: str) -> list[str]:
    if len(secret) < _MIN_DECLARED_SECRET:
        return []
    forms = [secret]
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
        if len(value) >= _MIN_DECLARED_SECRET and value not in forms:
            forms.append(value)
    return forms


def _newline_tolerant(secret: str) -> str:
    """One LF, CR, tab, or CRLF between characters. A doubled break does not match."""
    return "(?:\\r\\n|\\r|\\n|\\t)?".join(re.escape(char) for char in secret)


@lru_cache(maxsize=64)
def _compiled(
    credentials: tuple[str, ...],
) -> tuple[re.Pattern[str] | None, re.Pattern[str] | None]:
    spellings: list[str] = []
    tolerant: list[str] = []
    for secret in credentials:
        spellings.extend(secret_spellings(secret))
        if len(secret) >= _MIN_DECLARED_SECRET:
            tolerant.append(_newline_tolerant(secret))
    parts = [re.escape(item) for item in sorted(set(spellings), key=len, reverse=True)]
    parts.extend(tolerant)
    exact = re.compile("|".join(parts)) if parts else None
    raw = sorted(set(credentials), key=len, reverse=True)
    folded = re.compile("|".join(re.escape(item) for item in raw), re.IGNORECASE) if raw else None
    return exact, folded


def redact_shaped_secrets(text: str) -> str:
    redacted = text
    for pattern in _SHAPED:
        redacted = pattern.sub("[redacted]", redacted)
    return redacted


def redact_known_secrets(text: str, secrets: list[str] | tuple[str, ...] | None = None) -> str:
    """Pattern redaction still runs when no secrets are known."""
    found: list[str] = []
    for item in secrets or ():
        if isinstance(item, str) and len(item) >= _MIN_DECLARED_SECRET and item not in found:
            found.append(item)
    exact, folded = _compiled(tuple(sorted(found)))
    redacted = exact.sub("[redacted]", text) if exact is not None else text
    if folded is not None:
        redacted = folded.sub("[redacted]", redacted)
    return redact_shaped_secrets(redacted)


def trim_partial_redaction_marker(text: str) -> str:
    """Do not leave a cut in the middle of a redaction marker, such as ``Bearer [re``."""
    chars = list(text)
    end = len(chars)
    for _ in range(len(_MARKERS) + 1):
        head = "".join(chars[:end])
        trim = 0
        for marker in _MARKERS:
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
