"""Extract the full commit SHA from a GitHub main-ref response."""
import json
import re
import sys


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def invalid_constant(_value):
    raise ValueError("non-JSON constant")


try:
    ref = json.load(sys.stdin, object_pairs_hook=unique_object, parse_constant=invalid_constant)
    if ref["ref"] != "refs/heads/main" or ref["object"]["type"] != "commit":
        raise ValueError("unexpected ref")
    sha = ref["object"]["sha"]
    if re.fullmatch(r"[a-f0-9]{40}", sha) is None:
        raise ValueError("invalid SHA")
except (KeyError, TypeError, ValueError, RecursionError):
    sys.exit(1)
print(sha)
