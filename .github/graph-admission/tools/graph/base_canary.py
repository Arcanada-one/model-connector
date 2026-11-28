"""Base-declared canaries for the current-candidate route (DEC-AUP-0212).

CANARY CREDIT IS DISABLED. The producer runs what the range base declares and records what it
observed. The record never makes an entity `verified`, and C12 does not read it. A canary that fails
is still `failed`. Enabling credit needs a later decision (DEC-AUP-0212, gates G0-G3).

What is bound:

* WHAT may run comes from a declaration committed at the range BASE, read from Git objects.
* The command is a direct `python` or `node` run of a pinned script. Shells, package scripts and
  other launchers are refused (`not_measured`), because an unpinned file would define the command.
* The BODY is bound too: the base declaration pins every canary file by sha256. A pinned file that
  differs in the candidate tree, or a symlink anywhere on a path the command uses, gives `failed`
  without execution. The pinned files that run are copied from the BASE tree into a directory outside
  the candidate, so a file the pull request adds beside them is not on the runner's script path.
  Python runs with `-I -B`. The harness has to find candidate code from its working directory.

`failed`: the two cases above, or a canary that ran to completion with a non-zero exit. Every other
doubt is `not_measured`.

What is NOT contained, and why a pass is not evidence about the candidate:

* The canary executes candidate code in its own process tree. That code can print the expected line
  and exit 0, whatever the pinned test asserts.
* It runs under the producer's uid with no filesystem, network or process isolation. It can read what
  that user can read, including the parent's initial environment under /proc.
* After the run only the canary's own process group is killed. A process that starts a new session
  SURVIVES the verdict.
* Anything the harness imports or reads from the candidate tree comes from the pull request.
"""
from __future__ import annotations

import hashlib
import json
import os
import posixpath
import re
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path

DECLARATION_PATH = ".arcana/graph-canaries.v1.json"
DECLARATION_SCHEMA = "GraphBaseCanaries/v1"
RUN_SCHEMA = "BaseCanaryRun/v1"
ROW_ID = "v-base-canary"
RANK = {"verified": 0, "not_measured": 1, "failed": 2}
MAX_DECLARATION_BYTES = 256 * 1024
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
MAX_CANARIES = 32
MAX_TIMEOUT_SECONDS = 1800
GIT_TIMEOUT_SECONDS = 60
# Only these reach the canary. No token, no GITHUB_*, no runner file-command variable.
ENV_ALLOW = ("PATH", "LANG", "LC_ALL", "TZ", "COREPACK_HOME", "PNPM_HOME")
# Hard off: not a flag, input or environment setting. DEC-AUP-0212 allows credit only under a later
# decision, and in-process canaries like these never.
CREDIT_ENABLED = False
CREDIT_DISABLED_REASON = "BASE_CANARY_CREDIT_DISABLED (DEC-AUP-0212): the observation is recorded and grants nothing"
# Allow-lists, not deny-lists: every other launcher and option is refused.
_PYTHON_NAME = re.compile(r"python(3(\.\d{1,2})?)?")
PYTHON_OPTIONS = frozenset({"-I", "-B", "-P", "-u"})
NODE_OPTIONS = frozenset({"--test", "--test-reporter=tap", "--test-reporter=spec", "--test-reporter=dot",
                          "--no-warnings"})
_CANARY_KEYS = {"id", "entities", "argv", "cwd", "timeout_seconds", "expect", "files"}


def _git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, timeout=GIT_TIMEOUT_SECONDS)


def _tree_entry(repo: Path, commit: str, path: str) -> tuple[str, str] | None:
    """(mode, blob id) of a regular file at a commit, else None."""
    out = _git(repo, "--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path)
    if out.returncode != 0:
        return None
    for record in out.stdout.split(b"\0"):
        meta, tab, name = record.partition(b"\t")
        fields = meta.split()
        if tab and name.decode("utf-8", "surrogateescape") == path and len(fields) == 3 \
                and fields[1] == b"blob" and fields[0] in (b"100644", b"100755"):
            return fields[0].decode(), fields[2].decode()
    return None


def _relative(path) -> bool:
    return (isinstance(path, str) and bool(path) and not path.startswith(("/", "~", "-"))
            and not re.search(r"[\\\x00-\x1f\x7f]", path)
            and all(part not in ("", ".", "..") for part in path.split("/")))


def _canary_error(canary) -> str | None:
    if not isinstance(canary, dict) or set(canary) != _CANARY_KEYS:
        return f"a canary has exactly the keys {sorted(_CANARY_KEYS)}"
    if not isinstance(canary["id"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", canary["id"]):
        return "id is not a short plain name"
    for key in ("entities", "argv"):
        value = canary[key]
        if not isinstance(value, list) or not value or not all(
                isinstance(item, str) and item and "\0" not in item for item in value):
            return f"{key} is not a non-empty list of strings"
    if canary["cwd"] != "." and not _relative(canary["cwd"]):
        return "cwd is not a repository-relative directory"
    files = canary["files"]
    if not isinstance(files, list) or not files or not all(
            isinstance(item, dict) and set(item) == {"path", "sha256"} and _relative(item["path"])
            and isinstance(item["sha256"], str) and re.fullmatch(r"[0-9a-f]{64}", item["sha256"]) for item in files):
        return "files is not a non-empty list of {path, sha256}"
    if len({item["path"] for item in files}) != len(files):
        return "files lists a path twice"
    timeout = canary["timeout_seconds"]
    if type(timeout) is not int or not 1 <= timeout <= MAX_TIMEOUT_SECONDS:
        return f"timeout_seconds is not an integer in 1..{MAX_TIMEOUT_SECONDS}"
    expect = canary["expect"]
    if not isinstance(expect, dict) or set(expect) != {"passed_pattern", "min_passed"}:
        return "expect has exactly passed_pattern and min_passed"
    if type(expect["min_passed"]) is not int or expect["min_passed"] < 1:
        return "expect.min_passed is not a positive integer"
    try:
        pattern = re.compile(expect["passed_pattern"])
    except (re.error, TypeError):
        return "expect.passed_pattern is not a regular expression"
    if pattern.groups != 1:
        return "expect.passed_pattern needs exactly one group: the passed count"
    return None


def load_declaration(repo: Path, base: str) -> tuple[dict | None, str | None, str | None]:
    """(canaries by id, sha256 of the bytes, error) from the BASE commit. All None: no declaration."""
    if not re.fullmatch(r"[0-9a-f]{40}", base or ""):
        return None, None, "the range base is not an exact commit id"
    entry = _tree_entry(repo, base, DECLARATION_PATH)
    if entry is None:
        listed = _git(repo, "--literal-pathspecs", "ls-tree", "--full-tree", base, "--", DECLARATION_PATH)
        if listed.returncode == 0 and not listed.stdout:
            return None, None, None
        return None, None, "the base declaration is not a readable regular file"
    size = _git(repo, "cat-file", "-s", entry[1])
    if size.returncode != 0 or int(size.stdout) > MAX_DECLARATION_BYTES:
        return None, None, "the base declaration is unreadable or too large"
    raw = _git(repo, "cat-file", "blob", entry[1]).stdout
    digest = hashlib.sha256(raw).hexdigest()
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        return None, digest, "the base declaration is not JSON"
    if not isinstance(doc, dict) or doc.get("schema") != DECLARATION_SCHEMA \
            or not isinstance(doc.get("canaries"), list) or not 1 <= len(doc["canaries"]) <= MAX_CANARIES:
        return None, digest, f"the base declaration is not {DECLARATION_SCHEMA} with 1..{MAX_CANARIES} canaries"
    by_id: dict[str, dict] = {}
    for canary in doc["canaries"]:
        problem = _canary_error(canary)
        if problem is None and canary["id"] in by_id:
            problem = "duplicate id"
        if problem:
            # One bad entry voids the document: a partly read declaration could drop a failing canary.
            return None, digest, "malformed base declaration: " + problem
        by_id[canary["id"]] = canary
    return by_id, digest, None


def _named_paths(canary: dict):
    """Repository-relative paths the command's own words may name, seen from its cwd."""
    for word in canary["argv"]:
        for part in {word, word.partition("=")[2]}:
            if not part or part.startswith(("-", "/")):
                continue
            joined = posixpath.normpath(posixpath.join(canary["cwd"], part))
            if _relative(joined):
                yield joined


def _runner_kind(word: str) -> str | None:
    name = os.path.basename(word)
    return "python" if _PYTHON_NAME.fullmatch(name) else "node" if name == "node" else None


def _inside(path: str, repo: Path) -> bool:
    root = os.path.realpath(repo)
    return any(seen == root or seen.startswith(root + os.sep)
               for seen in (os.path.normpath(path), os.path.realpath(path)))


def command_shape(repo: Path, canary: dict) -> tuple[str | None, list[int], str | None]:
    """(runner kind, indexes of the script words, problem). Only a direct run of pinned scripts passes."""
    argv = canary["argv"]
    runner, kind = argv[0], _runner_kind(argv[0])
    if kind is None:
        return None, [], f"the command must start the runner directly (python or node), not {os.path.basename(runner)!r}"
    if "/" in runner and (not runner.startswith("/") or _inside(runner, repo)):
        return None, [], "the runner must not be a file of the repository"
    allowed = PYTHON_OPTIONS if kind == "python" else NODE_OPTIONS
    index = 1
    while index < len(argv) and argv[index].startswith("-"):
        if argv[index] not in allowed:
            return None, [], f"the {kind} option {argv[index]!r} is not allowed"
        index += 1
    if index == len(argv):
        return None, [], "the command names no script"
    every_word_is_a_test = kind == "node" and "--test" in argv[1:index]
    entries = list(range(index, len(argv))) if every_word_is_a_test else [index]
    pinned = {item["path"] for item in canary["files"]}
    for at in entries:
        word = argv[at]
        if word.startswith(("-", "/")) or posixpath.normpath(posixpath.join(canary["cwd"], word)) not in pinned:
            return None, [], f"the script the runner would execute, {word!r}, is not one of the pinned files"
    return kind, entries, None


def link_problem(repo: Path, head: str, canary: dict, *, on_disk: bool = False) -> str | None:
    """No symlink on the working directory or on any path a word names, walked one component at a time.

    Lexical normalisation alone is not enough: with a symlinked directory, `../x` opens another file
    than the text says.
    """
    cwd = [] if canary["cwd"] == "." else canary["cwd"].split("/")
    words = [(None, "")]
    for word in canary["argv"][1:]:
        words.extend((word, part) for part in {word, word.partition("=")[2]}
                     if part and not part.startswith("-"))
    for word, part in words:
        if part.startswith("/"):
            if _inside(part, repo):
                return f"the command names a repository file by an absolute path: {part}"
            continue
        walked: list[str] = []
        for component in cwd + part.split("/"):
            if component in ("", "."):
                continue
            if component == "..":
                if not walked:
                    return f"the path {part!r} climbs out of the repository"
                walked.pop()
                continue
            walked.append(component)
            rel = "/".join(walked)
            try:
                linked = on_disk and (repo / rel).is_symlink()
            except OSError:
                break    # not a usable path name, so nothing can be opened through it
            listed = _git(repo, "--literal-pathspecs", "ls-tree", "--full-tree", head, "--", rel)
            if linked or (listed.returncode == 0 and listed.stdout.startswith(b"120000 ")):
                where = "the working directory" if word is None else f"the path {word!r}"
                return f"{where} goes through the symlink {rel}"
    return None


def command_problem(repo: Path, base: str, head: str, canary: dict) -> str | None:
    """A direct runner, at least one pinned file named and no unpinned tracked one."""
    problem = command_shape(repo, canary)[2]
    if problem:
        return problem
    pinned = {item["path"] for item in canary["files"]}
    named = set(_named_paths(canary))
    for path in sorted(named - pinned):
        if _tree_entry(repo, base, path) is not None or _tree_entry(repo, head, path) is not None:
            return f"the command names the unpinned repository file {path}"
    if not named & pinned:
        return "the command names none of its pinned files, so the canary body is not identified"
    return None


def pin_problem(repo: Path, head: str, canary: dict, *, on_disk: bool = False) -> str | None:
    """Every pinned file must be, in the candidate, the regular file with the bytes BASE pinned."""
    for item in canary["files"]:
        path = item["path"]
        entry = _tree_entry(repo, head, path)
        if entry is None:
            return f"pinned canary file {path} is not a regular file in the candidate tree"
        blob = _git(repo, "cat-file", "blob", entry[1])
        if blob.returncode != 0 or hashlib.sha256(blob.stdout).hexdigest() != item["sha256"]:
            return f"pinned canary file {path} differs in the candidate tree: a pull request cannot judge itself"
        if on_disk:
            file = repo / path
            if file.is_symlink() or not file.is_file() \
                    or hashlib.sha256(file.read_bytes()).hexdigest() != item["sha256"]:
                return f"pinned canary file {path} differs on disk from what the base pinned"
    return None


def _checkout_problem(repo: Path, head: str) -> str | None:
    at = _git(repo, "rev-parse", "HEAD")
    if at.returncode != 0 or at.stdout.decode().strip() != head:
        return "the checkout is not the candidate head"
    status = _git(repo, "status", "--porcelain", "--untracked-files=no")
    if status.returncode != 0 or status.stdout.strip():
        return "tracked files differ from the candidate head"
    return None


def _materialise(repo: Path, base: str, canary: dict, into: Path) -> str | None:
    """Copy the pinned files from the BASE tree into a directory outside the candidate."""
    for item in canary["files"]:
        entry = _tree_entry(repo, base, item["path"])
        if entry is None:
            return f"pinned canary file {item['path']} is not a regular file in the base tree"
        blob = _git(repo, "cat-file", "blob", entry[1])
        if blob.returncode != 0 or hashlib.sha256(blob.stdout).hexdigest() != item["sha256"]:
            return f"pinned canary file {item['path']} in the base tree differs from its pin"
        target = into / item["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob.stdout)
        target.chmod(0o400)
    return None


def _runner_path(repo: Path, runner: str, env: dict) -> str | None:
    """The absolute runner to start. Relative PATH entries and the repository are never searched."""
    if runner.startswith("/"):
        found = runner if os.path.isfile(runner) else None
    else:
        search = os.pathsep.join(entry for entry in env.get("PATH", "").split(os.pathsep)
                                 if entry.startswith("/") and not _inside(entry, repo))
        found = shutil.which(runner, path=search) if search else None
    return found if found and not _inside(found, repo) else None


def _executed_argv(runner: str, canary: dict, kind: str, entries: list[int], harness: Path) -> list[str]:
    """The declared command with every word that names a pinned file pointed at its base copy."""
    pinned = {item["path"] for item in canary["files"]}
    words = [runner] + (["-I", "-B"] if kind == "python" else [])
    for at, word in enumerate(canary["argv"][1:], start=1):
        joined = posixpath.normpath(posixpath.join(canary["cwd"], word))
        is_path = at >= entries[0] and not word.startswith(("-", "/")) and joined in pinned
        words.append(str(harness / joined) if is_path else word)
    return words


def execute(repo: Path, base: str, head: str, canary: dict) -> dict:
    """Run one declared canary once and report only what was observed."""
    run = {"id": canary["id"], "entities": [], "argv": list(canary["argv"]), "cwd": canary["cwd"],
           "exit_code": None, "timed_out": False, "passed": None, "output_sha256": None, "output_tail": "",
           "verdict": "not_measured", "reason": ""}
    kind, entries, problem = command_shape(repo, canary)
    if problem:
        run["reason"] = problem
        return run
    linked = link_problem(repo, head, canary, on_disk=True)
    if linked:
        run["verdict"], run["reason"] = "failed", linked
        return run
    problem = command_problem(repo, base, head, canary)
    if problem:
        run["reason"] = problem
        return run
    changed = pin_problem(repo, head, canary)
    if changed:
        run["verdict"], run["reason"] = "failed", changed
        return run
    problem = _checkout_problem(repo, head)
    if problem:
        run["reason"] = problem
        return run
    changed = pin_problem(repo, head, canary, on_disk=True)
    if changed:
        run["verdict"], run["reason"] = "failed", changed
        return run
    cwd = (repo / canary["cwd"]).resolve()
    if cwd != repo and repo not in cwd.parents:
        run["reason"] = "cwd resolves outside the repository"
        return run
    with tempfile.TemporaryDirectory(prefix="base-canary-") as scratch:
        home = Path(scratch) / "home"
        home.mkdir()
        env = {key: os.environ[key] for key in ENV_ALLOW if key in os.environ}
        env.update(HOME=str(home), TMPDIR=scratch, CI="true", NO_COLOR="1", FORCE_COLOR="0")
        log = Path(scratch) / "output.log"
        runner = _runner_path(repo, canary["argv"][0], env)
        if runner is None:
            run["reason"] = "the canary could not be started: no runner outside the repository"
            return run
        harness_dir = tempfile.TemporaryDirectory(prefix="base-canary-harness-")
        try:
            harness = Path(harness_dir.name).resolve()
            problem = "the harness directory is inside the candidate" if _inside(str(harness), repo) else None
            changed = problem or _materialise(repo, base, canary, harness)
            if changed:
                run["verdict"], run["reason"] = ("not_measured" if problem else "failed"), changed
                return run
            with log.open("wb") as sink:
                proc = subprocess.Popen(_executed_argv(runner, canary, kind, entries, harness), cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                        stdout=sink, stderr=subprocess.STDOUT, start_new_session=True)
                try:
                    proc.wait(timeout=canary["timeout_seconds"])
                except subprocess.TimeoutExpired:
                    run["timed_out"] = True
                finally:
                    # Only the canary's own process group. A process that started a new session is
                    # NOT killed and can outlive the verdict: a known open limit of DEC-AUP-0212.
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                    proc.wait()
        except (OSError, ValueError) as exc:
            run["reason"] = f"the canary could not be started: {type(exc).__name__}"
            return run
        finally:
            harness_dir.cleanup()
        size = log.stat().st_size
        with log.open("rb") as source:
            raw = source.read(MAX_OUTPUT_BYTES)
    run["output_sha256"] = hashlib.sha256(raw).hexdigest()
    text = raw.decode("utf-8", "replace")
    run["output_tail"] = text[-2000:]
    if run["timed_out"]:
        run["reason"] = f"no result within {canary['timeout_seconds']} s"
        return run
    run["exit_code"] = proc.returncode
    if size > MAX_OUTPUT_BYTES:
        run["reason"] = "the output exceeded the capture limit"
        return run
    after = _checkout_problem(repo, head) or pin_problem(repo, head, canary, on_disk=True)
    if after:
        run["reason"] = "after the run: " + after
        return run
    if proc.returncode < 0:
        run["reason"] = f"the canary was ended by signal {-proc.returncode}"
        return run
    if proc.returncode != 0:
        run["verdict"], run["reason"] = "failed", f"exit code {proc.returncode}"
        return run
    counts = re.findall(canary["expect"]["passed_pattern"], text)
    if not counts or not str(counts[-1]).isdigit():
        run["reason"] = "exit 0 without a counted success"
        return run
    run["passed"] = int(counts[-1])
    if run["passed"] < canary["expect"]["min_passed"]:
        run["reason"] = f"{run['passed']} passed, {canary['expect']['min_passed']} required"
        return run
    run["verdict"], run["reason"] = "verified", f"exit 0, {run['passed']} passed"
    return run


def _entity_verdicts(runs: list[dict]) -> dict[str, str]:
    out: dict[str, str] = {}
    for run in runs:
        for entity in run["entities"]:
            if entity not in out or RANK[run["verdict"]] > RANK[out[entity]]:
                out[entity] = run["verdict"]
    return out


def produce(repo: Path, base: str, head: str, needing: set[str]) -> dict | None:
    """Producer half. None means «the base declares nothing for these entities»: behave as before.

    Only canaries that list an entity which needs one are run, and verify.py knows that set only
    after impact is computed, which is why this runs inside the verifier rather than before it.
    """
    repo = Path(repo).resolve()
    canaries, digest, error = load_declaration(repo, base)
    if canaries is None and error is None:
        return None
    payload = {"schema": RUN_SCHEMA, "base": base, "head": head, "declaration": DECLARATION_PATH,
               "declaration_sha256": digest, "error": error, "credit": "enabled" if CREDIT_ENABLED else "disabled",
               "runs": [], "entity_verdicts": {}}
    if error:
        return payload
    for canary in canaries.values():
        wanted = sorted(set(canary["entities"]) & needing)
        if not wanted:
            continue
        try:
            run = execute(repo, base, head, canary)
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            run = {"id": canary["id"], "argv": list(canary["argv"]), "cwd": canary["cwd"], "exit_code": None,
                   "timed_out": False, "passed": None, "output_sha256": None, "output_tail": "",
                   "verdict": "not_measured", "reason": f"the canary run broke: {type(exc).__name__}"}
        run["entities"] = wanted
        payload["runs"].append(run)
    if not payload["runs"]:
        return None
    payload["entity_verdicts"] = _entity_verdicts(payload["runs"])
    return payload


def validate_row(repo: Path, base: str, head: str, row: dict) -> tuple[set[str], list[str]]:
    """Gate half: (entities this row may cover, problems). Any problem voids the whole row.

    This checks that the record agrees with the BASE declaration and with Git. It cannot show that
    the process ran: the caller must first hold an eligible same-run capture of the producer.
    """
    repo = Path(repo).resolve()
    payload = row.get("base_canary") if isinstance(row, dict) else None
    if not isinstance(payload, dict) or row.get("id") != ROW_ID or row.get("kind") != "canary":
        return set(), ["not a base-canary row"]
    canaries, digest, error = load_declaration(repo, base)
    if canaries is None or error:
        return set(), [error or "the base commit declares no canary"]
    problems: list[str] = []
    if payload.get("schema") != RUN_SCHEMA or payload.get("error"):
        problems.append("the run record is not a clean " + RUN_SCHEMA)
    if payload.get("base") != base or payload.get("head") != head:
        problems.append("the run record is bound to another range")
    if payload.get("declaration_sha256") != digest:
        problems.append("the run record used another declaration than the one at base")
    runs = payload.get("runs")
    if not isinstance(runs, list) or not runs or not all(isinstance(run, dict) for run in runs):
        return set(), problems + ["the run record holds no runs"]
    seen: set[str] = set()
    for run in runs:
        canary = canaries.get(run.get("id")) if isinstance(run.get("id"), str) else None
        if canary is None or run["id"] in seen:
            return set(), problems + ["a run names an undeclared or repeated canary"]
        seen.add(run["id"])
        entities = run.get("entities")
        if not isinstance(entities, list) or not entities \
                or not all(isinstance(item, str) and item in canary["entities"] for item in entities):
            return set(), problems + [f"{run['id']}: lists an entity its declaration does not"]
        if run.get("argv") != canary["argv"] or run.get("cwd") != canary["cwd"]:
            problems.append(f"{run['id']}: command differs from the declaration")
        if run.get("verdict") not in RANK:
            return set(), problems + [f"{run['id']}: verdict is not tri-valued"]
        if run["verdict"] == "verified":
            if run.get("exit_code") != 0 or run.get("timed_out") is not False \
                    or type(run.get("passed")) is not int or run["passed"] < canary["expect"]["min_passed"]:
                problems.append(f"{run['id']}: «verified» disagrees with its own observation")
            unbound = (link_problem(repo, head, canary) or command_problem(repo, base, head, canary)
                       or pin_problem(repo, head, canary))
            if unbound:
                problems.append(f"{run['id']}: {unbound}")
    verdicts = _entity_verdicts(runs)
    for entity in verdicts:
        owed = {cid for cid, canary in canaries.items() if entity in canary["entities"]}
        if not owed <= seen:
            problems.append(f"{entity}: not every canary declared for it was run")
    if payload.get("entity_verdicts") != verdicts:
        problems.append("entity verdicts differ from what the runs give")
    surplus = set(row.get("entities") or []) - set(verdicts)
    if surplus:
        problems.append("the row names entities no run covers")
    if problems:
        return set(), problems
    return {entity for entity, verdict in verdicts.items() if verdict == "verified"}, []


def judge_receipt(repo: Path, base: str, head: str, doc: dict) -> tuple[set[str], set[str], list[str]]:
    """(row ids the gate may trust, entities covered, problems) for one same-run receipt.

    A row could be trusted only if it validates AND no verdict row claims more than the record gives.
    While credit is disabled no row is trusted and nothing is covered; problems are still reported.
    """
    rows = [row for row in (doc.get("verifiers") or []) if isinstance(row, dict) and "base_canary" in row]
    if not rows:
        return set(), set(), []
    if len(rows) != 1:
        return set(), set(), ["a receipt carries at most one base-canary row"]
    covered, problems = validate_row(repo, base, head, rows[0])
    if problems:
        return set(), set(), problems
    given = rows[0]["base_canary"]["entity_verdicts"]
    for record in doc.get("verdicts") or []:
        if isinstance(record, dict) and record.get("verdict") == "verified" \
                and ROW_ID in (record.get("verifier_ids") or []) and given.get(record.get("entity")) != "verified":
            return set(), set(), [f"{record.get('entity')}: verified on a canary that did not verify it"]
    if not CREDIT_ENABLED:
        return set(), set(), []
    return {ROW_ID}, covered, []
