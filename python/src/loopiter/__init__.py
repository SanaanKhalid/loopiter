"""Loopiter Python: dependency-free, no telemetry. The controller defaults to autonomous with self-improving on. The worker runs unless --disable or LOOPITER_DISABLE=1 is set."""

from ._validation import LoopiterError, fingerprint
from .acceptance_gate import (
    decide_retention,
    empty_rejection_ledger,
    empty_retention_ledger,
    headroom_decisive_requirement,
    ledger_blocks,
    load_rejection_ledger,
    load_retention_ledger,
    next_best_ever,
    not_measured_retention,
    rejection_proposal_key,
    remember_rejection,
    remember_retention_decision,
)
from .client import DeploymentAdapter, FeedbackLoop
from .cohorts import assign_cohort
from .eval_lock import check_eval_leakage, lock_eval_set, verify_eval_lock
from .feedback import served_answer_id
from .improvement import (
    CallbackContext,
    ImprovementController,
    ImprovementWorkflow,
    warn_ambiguous_improvement_disable,
)
from .improvement_evidence import (
    compare,
    minimum_certifiable_audit_units,
    prepare_dataset,
    promotion_retention,
    validate_change,
    validate_policy,
)
from .playbook import (
    CURATOR_SYSTEM_PROMPT,
    DEFAULT_MAX_REMOVAL_FRACTION,
    PLAYBOOK_VERSION,
    SECTION_MAX_CODE_POINTS,
    apply_curator_text,
    bullet_texts,
    curator_user_prompt,
    empty_playbook,
    fit_playbook,
    load_playbook,
    merge_playbook,
    normalize_bullet_text,
    record_bullet_feedback,
    serialize_playbook,
)
from .store import FeedbackStore, InMemoryStore, StoreTransaction

__version__ = "0.3.0a1"
__all__ = [
    "DeploymentAdapter",
    "FeedbackLoop",
    "FeedbackStore",
    "InMemoryStore",
    "LoopiterError",
    "StoreTransaction",
    "fingerprint",
    "served_answer_id",
    "assign_cohort",
    "CallbackContext",
    "ImprovementController",
    "ImprovementWorkflow",
    "check_eval_leakage",
    "compare",
    "decide_retention",
    "empty_rejection_ledger",
    "empty_retention_ledger",
    "headroom_decisive_requirement",
    "ledger_blocks",
    "load_rejection_ledger",
    "load_retention_ledger",
    "lock_eval_set",
    "minimum_certifiable_audit_units",
    "next_best_ever",
    "not_measured_retention",
    "rejection_proposal_key",
    "verify_eval_lock",
    "prepare_dataset",
    "promotion_retention",
    "remember_rejection",
    "remember_retention_decision",
    "validate_change",
    "validate_policy",
    "warn_ambiguous_improvement_disable",
    "CURATOR_SYSTEM_PROMPT",
    "DEFAULT_MAX_REMOVAL_FRACTION",
    "PLAYBOOK_VERSION",
    "SECTION_MAX_CODE_POINTS",
    "apply_curator_text",
    "bullet_texts",
    "curator_user_prompt",
    "empty_playbook",
    "fit_playbook",
    "load_playbook",
    "merge_playbook",
    "normalize_bullet_text",
    "record_bullet_feedback",
    "serialize_playbook",
]
