#!/usr/bin/env python3
"""Validate supplied ProgramDecision/v1 documents; never issue decision authority.

Uses the repository's existing jsonschema 4.23.0 dependency and a fixed local
schema. No remote schema, policy interpreter, baseline or document rewrite.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import stat
import sys
from pathlib import Path

try:
    from jsonschema import Draft202012Validator
except ImportError:
    Draft202012Validator = None

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = ROOT / "contracts/program-decision/program-decision.v1.json"
MAX_BYTES = 1024 * 1024
MAX_DEPTH = 32


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def reject_constant(_value):
    raise ValueError("nonfinite JSON number")


def bounded_depth(value, depth=0):
    if depth > MAX_DEPTH:
        raise ValueError("JSON nesting limit exceeded")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("nonfinite JSON number")
    children = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    for child in children:
        bounded_depth(child, depth + 1)


def read_document(path):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("input must be a regular file, not a symlink")
    with path.open("rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("JSON byte limit exceeded")
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                       parse_constant=reject_constant)
    bounded_depth(value)
    return raw, value


def load_schema():
    if Draft202012Validator is None:
        raise RuntimeError("jsonschema dependency unavailable")
    raw, schema = read_document(SCHEMA_PATH)
    Draft202012Validator.check_schema(schema)
    return raw, schema


def validate_document(document, schema):
    """Pure structural validation; schema injection is for library tests only."""
    validator = Draft202012Validator(schema)
    findings = []
    for error in validator.iter_errors(document):
        findings.append({"code": "SCHEMA_VIOLATION", "path": list(error.absolute_path),
                         "rule": error.validator})
    return sorted(findings, key=lambda item: json.dumps(item, sort_keys=True))


def check_file(path, schema):
    try:
        raw, document = read_document(path)
    except (OSError, ValueError, UnicodeError, RecursionError):
        return {"path": str(path), "verdict": "violation", "sha256": None,
                "findings": [{"code": "UNREADABLE_OR_AMBIGUOUS_JSON"}]}
    findings = validate_document(document, schema)
    if re.fullmatch(r"DEC-AUP-[0-9]{4}\.json", path.name):
        if not isinstance(document, dict) or document.get("id") != path.stem:
            findings.append({"code": "DECISION_ID_FILENAME_MISMATCH", "path": ["id"]})
    return {"path": str(path), "verdict": "violation" if findings else "conformant",
            "sha256": hashlib.sha256(raw).hexdigest(), "findings": findings}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=ROOT)
    parser.add_argument("--decision", type=Path, action="append",
                        help="explicit input relative to --repo; repeat for multiple inputs")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        paths = [p if p.is_absolute() else args.repo / p for p in args.decision] if args.decision else sorted(
            (args.repo / "governance/decisions").glob("DEC-AUP-*.json"))
        protected = [SCHEMA_PATH, Path(__file__), *paths]
        if args.out and args.out.resolve() in {path.resolve() for path in protected}:
            args.out = None
            raise ValueError("output must not overwrite input or checker source")
        schema_raw, schema = load_schema()
        if not paths:
            raise ValueError("no decision documents selected")
        rows = [check_file(path, schema) for path in paths]
        verdict = "violation" if any(row["verdict"] == "violation" for row in rows) else "conformant"
        report = {"schema": "ProgramDecisionValidationReceipt/v1", "verdict": verdict,
                  "schema_ref": {"path": str(SCHEMA_PATH), "sha256": hashlib.sha256(schema_raw).hexdigest()},
                  "tool_ref": {"path": str(Path(__file__).resolve()),
                               "sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()},
                  "documents": rows, "runtime_authorized": False,
                  "scope": "Structural conformance of supplied documents only; no semantic, number-reservation, authority or runtime verdict"}
        code = 1 if verdict == "violation" else 0
    except Exception as error:
        # Failure to run the checker never becomes conformance; do not log input values.
        report = {"schema": "ProgramDecisionValidationReceipt/v1", "verdict": "not_measured",
                  "code": "CHECKER_UNAVAILABLE", "error_class": type(error).__name__,
                  "runtime_authorized": False}
        code = 2
    text = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    print(text if args.json else report["verdict"], end="" if args.json else "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
