#!/usr/bin/python3 -I
"""Roadmapper provider-neutral offline test environment (M140.40).

One manager for every executor (Codex, Claude, local) and role (CODE,
REVIEW, technical HELPER):

  analyze    lockfile analysis and cache difference, no side effects
  prepare    controlled, unprivileged preparation of a versioned npm cache
             generation and declared fixtures (no npm, no package code,
             no lifecycle scripts, allowlisted sources and bound hashes)
  preflight  runtime, cache, fixture and isolation readiness before any
             model start; differentiated diagnostics with an action
  run        test script in a private writable copy of the exact candidate
             (or base) with disposable HOME, offline cache and receipt
  retention  idempotent size and age based cleanup of generations
  verify-receipt  recompute a receipt hash and optional tree binding

Only the Python standard library is used. The candidate and all lockfiles are
untrusted data. Exit codes: 0 ready/passed, 2 invalid input or policy
violation, 3 environment not ready (infrastructure), 124 timeout,
125 runner/infrastructure failure, otherwise the test exit code.
"""

import argparse
import base64
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

FORMAT = 1
EXIT_INVALID, EXIT_NOT_READY, EXIT_TIMEOUT, EXIT_INFRA = 2, 3, 124, 125
PROFILE_PATH = ".roadmapper/test-profile.json"
CORE_RUNTIMES = ("node", "npm", "tsc", "go", "python", "postgresql", "chromium")
NAME = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
FIXTURE_NAME = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
DIGEST = re.compile(r"^[a-f0-9]{64}$")
VERSION_SPEC = re.compile(r"^(any|lockfile|[0-9]+(\.[0-9]+){0,2})$")
SAFE_REL = re.compile(r"^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(/[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*)*$")
CACHE_TIME = 1700000000000  # fixed index time keeps generations reproducible
OUTPUT_LIMIT = 4 << 20
EXCLUDED_TOP = (".git", "node_modules")


class RunCancelled(SystemExit):
    pass


def cancel_run(*_):
    raise RunCancelled(EXIT_INFRA)


class Failure(Exception):
    def __init__(self, code, detail, exit_code=EXIT_INVALID):
        super().__init__(detail)
        self.code, self.detail, self.exit_code = code, detail, exit_code


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def read_limited(path, limit, what):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise Failure("invalid_" + what, f"{what} is not a regular file")
    if info.st_size > limit:
        raise Failure("invalid_" + what, f"{what} exceeds {limit} bytes")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise Failure("invalid_" + what, f"{what} exceeds {limit} bytes")
    return data


def load_json(data, what):
    try:
        return json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise Failure("invalid_" + what, f"{what} is not valid JSON: {e.__class__.__name__}")


def strict_keys(obj, allowed, what):
    if not isinstance(obj, dict):
        raise Failure("invalid_" + what, f"{what} must be an object")
    extra = sorted(set(obj) - set(allowed))
    if extra:
        raise Failure("invalid_" + what, f"{what} has unsupported keys: {', '.join(extra)}")


# --------------------------------------------------------------------------
# Tree digests. Directories and regular files use exactly the format of the
# agent's testTreeDigest (agent/isolated_tests_linux.go) so either side can
# verify a sealed cache generation. Symlinks are only accepted in candidate
# trees and recorded with their target.

def tree_digest(root, exclude_top=(), *, git_modes=False):
    h = hashlib.sha256()
    count = [0, 0]

    def walk(path, rel):
        with os.scandir(path) as it:
            entries = sorted(it, key=lambda e: e.name)
        for entry in entries:
            name = entry.name
            if not rel and name in exclude_top:
                continue
            if "\n" in name or "\r" in name:
                raise Failure("invalid_export", "file name contains a line break")
            child = f"{rel}/{name}" if rel else name
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                h.update(f"d {child}\n".encode())
                walk(entry.path, child)
            elif stat.S_ISREG(info.st_mode):
                count[0] += 1
                count[1] += info.st_size
                # Git records the owner execute bit. Do not change the sealed
                # cache/fixture format shared with the Go resource verifier.
                tag = ("100755" if info.st_mode & stat.S_IXUSR else "100644") if git_modes else "f"
                h.update(f"{tag} {file_sha256(entry.path)} {child}\n".encode())
            elif stat.S_ISLNK(info.st_mode):
                h.update(f"l {sha256_bytes(os.readlink(entry.path).encode())} {child}\n".encode())
            else:
                raise Failure("invalid_export", f"special file in tree: {child}")
    walk(root, "")
    return h.hexdigest(), count[0], count[1]


def candidate_digest(root):
    return tree_digest(root, EXCLUDED_TOP, git_modes=True)


def seal(root, keep_root_writable=False):
    for path, dirs, files in os.walk(root, topdown=False):
        for name in files:
            os.chmod(os.path.join(path, name), 0o444)
        if path != root or not keep_root_writable:
            os.chmod(path, 0o555)


def publish(staging, final):
    """Atomically publish a sealed tree. The root becomes read-only after the
    rename because renaming a directory updates its '..' entry."""
    seal(staging, keep_root_writable=True)
    try:
        os.rename(staging, final)
    except OSError as e:
        if e.errno in (errno.EEXIST, errno.ENOTEMPTY):
            unseal_remove(staging)  # a concurrent identical generation won
            return False
        raise
    os.chmod(final, 0o555)
    return True


def unseal_remove(root):
    if not os.path.lexists(root):
        return True
    for path, dirs, files in os.walk(root):
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
    shutil.rmtree(root, ignore_errors=True)
    return not os.path.lexists(root)


# --------------------------------------------------------------------------
# Policy (operator owned) and profile (candidate declared, untrusted)

POLICY_KEYS = {"version", "store", "registries", "lifecycle_scripts", "max_tarball_bytes", "max_generation_bytes",
               "retention", "runtimes", "fixtures", "run_timeout_seconds"}
RUNTIME_KEYS = {"path", "version_args", "version_pattern", "sha256", "bundle", "path_dirs", "env", "needs_sockets", "smoke",
                "smoke_timeout_seconds"}


def load_policy(path, store_override=None):
    data = read_limited(path, 1 << 20, "policy")
    if data is None:
        raise Failure("policy_missing", "test environment policy is not installed", EXIT_NOT_READY)
    policy = load_json(data, "policy")
    strict_keys(policy, POLICY_KEYS, "policy")
    if policy.get("version") != FORMAT:
        raise Failure("invalid_policy", "unsupported policy version")
    registries = policy.get("registries", [])
    if not isinstance(registries, list) or not all(isinstance(r, str) for r in registries):
        raise Failure("invalid_policy", "registries must be a list of URLs")
    for r in registries:
        u = urllib.parse.urlsplit(r)
        if u.scheme != "https" or not u.hostname or u.username or u.password or u.query or u.fragment or not r.endswith("/"):
            raise Failure("invalid_policy", f"registry must be a public https URL ending in '/': {r}")
    if policy.get("lifecycle_scripts", "deny") not in ("deny", "skip"):
        raise Failure("invalid_policy", "lifecycle_scripts must be deny or skip")
    runtimes = policy.get("runtimes", {})
    strict_keys(runtimes, set(runtimes), "policy")
    for name, spec in runtimes.items():
        if not NAME.match(name):
            raise Failure("invalid_policy", f"invalid runtime name {name}")
        strict_keys(spec, RUNTIME_KEYS, "policy")
        if not isinstance(spec.get("path"), str) or not os.path.isabs(spec["path"]):
            raise Failure("invalid_policy", f"runtime {name} needs an absolute path")
        smoke = spec.get("smoke")
        if smoke is not None and (not isinstance(smoke, str) or not 0 < len(smoke) <= 4096 or "\x00" in smoke):
            raise Failure("invalid_policy", f"runtime {name} smoke must be a bash script of at most 4096 bytes")
        if not isinstance(spec.get("smoke_timeout_seconds", 60), int) or not 1 <= spec.get("smoke_timeout_seconds", 60) <= 300:
            raise Failure("invalid_policy", f"runtime {name} smoke_timeout_seconds must be 1..300")
        for d in [spec.get("bundle")] + list(spec.get("path_dirs", [])):
            if d is not None and (not isinstance(d, str) or not os.path.isabs(d) or d.rstrip("/") in ("", "/usr", "/usr/local", "/home", "/root", "/etc")):
                raise Failure("invalid_policy", f"runtime {name} bundle must be a dedicated absolute directory")
    fixtures = policy.get("fixtures", [])
    if not isinstance(fixtures, list):
        raise Failure("invalid_policy", "fixtures must be a list")
    for f in fixtures:
        strict_keys(f, {"name", "version", "sha256", "source", "projects", "shared"}, "policy")
        if not FIXTURE_NAME.match(str(f.get("name"))) or not DIGEST.match(str(f.get("sha256"))) or \
                not isinstance(f.get("version"), str) or not os.path.isabs(str(f.get("source", ""))):
            raise Failure("invalid_policy", "fixture needs name, version, sha256 and absolute source")
        if not f.get("shared") and not (isinstance(f.get("projects"), list) and f["projects"]):
            raise Failure("invalid_policy", f"fixture {f['name']} must list authorized projects or be marked shared")
    store = store_override or policy.get("store")
    if not isinstance(store, str) or not os.path.isabs(store):
        raise Failure("invalid_policy", "policy needs an absolute store path")
    policy["store"] = store
    policy["_sha256"] = sha256_bytes(data)
    return policy


def load_profile(root):
    if unsafe_component(root, PROFILE_PATH):
        raise Failure("invalid_profile", "unsafe test profile directory")
    data = read_limited(os.path.join(root, PROFILE_PATH), 64 << 10, "profile")
    if data is None:
        return None, None
    profile = load_json(data, "profile")
    strict_keys(profile, {"version", "runtimes", "npm", "offline", "fixtures", "optional", "manual_checks", "external_checks"}, "profile")
    if profile.get("version") != FORMAT:
        raise Failure("invalid_profile", "unsupported profile version")
    runtimes = profile.get("runtimes", {})
    if not isinstance(runtimes, dict) or len(runtimes) > 16:
        raise Failure("invalid_profile", "runtimes must be an object")
    for name, spec in runtimes.items():
        if not NAME.match(name) or not isinstance(spec, str) or not VERSION_SPEC.match(spec):
            raise Failure("invalid_profile", f"invalid runtime requirement {name}")
        if spec == "lockfile" and name != "tsc":
            raise Failure("invalid_profile", "only tsc may be resolved from the lockfile")
    npm = profile.get("npm")
    if npm is not None:
        strict_keys(npm, {"lockfiles"}, "profile")
        lockfiles = npm.get("lockfiles", ["package-lock.json"])
        if not isinstance(lockfiles, list) or not 0 < len(lockfiles) <= 8 or \
                not all(isinstance(p, str) and SAFE_REL.match(p) and p.endswith("package-lock.json") for p in lockfiles):
            raise Failure("invalid_profile", "npm.lockfiles must list relative package-lock.json paths")
        npm["lockfiles"] = lockfiles
    fixtures = profile.get("fixtures", [])
    if not isinstance(fixtures, list) or len(fixtures) > 32:
        raise Failure("invalid_profile", "fixtures must be a list")
    for f in fixtures:
        strict_keys(f, {"name", "version", "sha256"}, "profile")
        if not FIXTURE_NAME.match(str(f.get("name"))) or not isinstance(f.get("version"), str) or not DIGEST.match(str(f.get("sha256"))):
            raise Failure("invalid_profile", "fixture needs name, version and sha256")
    for key in ("optional", "manual_checks", "external_checks"):
        values = profile.get(key, [])
        if not isinstance(values, list) or len(values) > 32 or not all(isinstance(v, str) and 0 < len(v) <= 200 for v in values):
            raise Failure("invalid_profile", f"{key} must be a list of short strings")
    offline = profile.get("offline", {})
    strict_keys(offline, {"go", "python"}, "profile")
    for language, lockfiles in offline.items():
        if language not in runtimes or not isinstance(lockfiles, list) or not 1 <= len(lockfiles) <= 16 or not all(
                isinstance(path, str) and SAFE_REL.fullmatch(path) and
                (os.path.basename(path) == "go.sum" if language == "go" else path.endswith((".txt", ".lock")))
                for path in lockfiles):
            raise Failure("invalid_profile", f"invalid {language} offline lockfiles")
    profile["_sha256"] = sha256_bytes(data)
    return profile, data


# --------------------------------------------------------------------------
# npm lockfile analysis

def sri_sha512(integrity):
    for token in str(integrity or "").split():
        algo, _, value = token.partition("-")
        if algo == "sha512":
            try:
                raw = base64.b64decode(value, validate=True)
            except ValueError:
                return None
            return raw if len(raw) == 64 else None
    return None


def within(root, rel):
    # Keep the root descriptor intact (including /proc/self/fd/N). Walk
    # lexical components so neither symlinks nor a temporary escape via ..
    # can select an external source, even with a relative candidate root.
    if os.path.isabs(rel) or "\x00" in rel:
        return False
    parts = []
    for part in rel.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if not parts:
                return False
            parts.pop()
        else:
            parts.append(part)
            if os.path.islink(os.path.join(root, *parts)):
                return False
    return True


def analyze_lockfile(root, rel, policy, meta=None):
    """Return (packages, violations, digest) for one lockfile of an untrusted
    tree. meta (optional dict) receives the lockfile's package keys and the
    entries that passed validation (key -> package), for workspace coverage
    and the lockfile-bound tsc."""
    violations, packages = [], []
    lock_dir = os.path.dirname(rel)
    data = read_limited(os.path.join(root, rel), 32 << 20, "lockfile")
    if data is None:
        return [], [{"code": "lockfile_missing", "package": rel,
                     "detail": f"{rel} is required by the test profile (npm.lockfiles) but missing"}], None
    lock = load_json(data, "lockfile")
    if not isinstance(lock, dict) or lock.get("lockfileVersion") not in (2, 3) or not isinstance(lock.get("packages"), dict):
        return [], [{"code": "lockfile_unsupported", "package": rel, "detail": "lockfileVersion 2 or 3 with packages is required"}], sha256_bytes(data)
    npmrc = read_limited(os.path.join(root, lock_dir, ".npmrc"), 64 << 10, "npmrc")
    if npmrc is not None and re.search(rb"(?im)^\s*(registry|@[^:\s]+:registry|//|_auth|_authToken|_password|cafile|proxy|https-proxy)\b", npmrc):
        violations.append({"code": "npmrc_source", "package": os.path.join(lock_dir, ".npmrc"),
                           "detail": "project .npmrc selects a registry, proxy or credentials"})
    registries = policy.get("registries", [])
    scripts = policy.get("lifecycle_scripts", "deny")
    if meta is not None:
        meta.update(keys=set(lock["packages"]), accepted={})
    for key, entry in sorted(lock["packages"].items()):
        if key == "" or not isinstance(entry, dict):
            continue
        name = entry.get("name") or key.rsplit("node_modules/", 1)[-1]
        label = f"{name}@{entry.get('version', '?')}"
        if entry.get("inBundle"):
            continue
        if entry.get("hasInstallScript"):
            if scripts == "deny":
                violations.append({"code": "lifecycle_script", "package": label,
                                   "detail": "package declares install scripts; they never run here and the policy denies such packages"})
            else:
                violations.append({"code": "lifecycle_script_skipped", "package": label, "severity": "notice",
                                   "detail": "install scripts are skipped (ignore-scripts)"})
        resolved = entry.get("resolved")
        if entry.get("link"):
            if not isinstance(resolved, str) or os.path.isabs(resolved) or not within(os.path.join(root, lock_dir), resolved) \
                    or not within(root, os.path.join(lock_dir, resolved)):
                violations.append({"code": "foreign_path", "package": label, "detail": "workspace link leaves the candidate"})
            continue
        if not isinstance(resolved, str):
            if entry.get("dev") is not None or entry.get("version"):
                violations.append({"code": "resolved_missing", "package": label, "detail": "no resolved source; npm would need registry metadata"})
            continue
        if resolved.startswith("file:"):
            local = resolved[5:]
            if os.path.isabs(local) or not within(root, os.path.join(lock_dir, local)):
                violations.append({"code": "foreign_path", "package": label, "detail": "file dependency leaves the candidate"})
            elif not os.path.isfile(os.path.join(root, lock_dir, local)) and not os.path.isdir(os.path.join(root, lock_dir, local)):
                violations.append({"code": "local_missing", "package": label, "detail": f"local source {local} is missing"})
            continue
        url = urllib.parse.urlsplit(resolved)
        if url.scheme not in ("https", "http"):
            violations.append({"code": "unsupported_source", "package": label,
                               "detail": f"unsupported source scheme {re.sub(r'[^a-z0-9+.-]', '', url.scheme)[:20] or 'none'}"})
            continue
        if url.username or url.password or "@" in url.netloc:
            violations.append({"code": "credentials_in_url", "package": label, "detail": "resolved URL contains credentials"})
            continue
        if url.query or url.fragment or any(p in ("..", ".") for p in urllib.parse.unquote(url.path).split("/")):
            violations.append({"code": "unsupported_source", "package": label, "detail": "URL with query, fragment or dot segments"})
            continue
        if not any(resolved.startswith(r) for r in registries):
            violations.append({"code": "registry_not_allowed", "package": label, "detail": f"registry {url.scheme}://{url.netloc}/ is not authorized"})
            continue
        integrity = entry.get("integrity")
        if not integrity:
            violations.append({"code": "integrity_missing", "package": label, "detail": "lockfile entry has no integrity"})
            continue
        if sri_sha512(integrity) is None:
            violations.append({"code": "integrity_weak", "package": label, "detail": "sha512 integrity is required"})
            continue
        sha512 = "sha512-" + base64.b64encode(sri_sha512(integrity)).decode()
        packages.append({"name": name, "version": entry.get("version"), "url": resolved, "integrity": sha512})
        if meta is not None:
            meta["accepted"][key] = packages[-1]
    return packages, violations, sha256_bytes(data)


DEPENDENCY_FIELDS = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
                     "bundleDependencies", "bundledDependencies", "workspaces")
# Discovery of npm manifests in an untrusted tree: bounded, symlinks are
# never followed, installed/vendored dependency directories and VCS
# metadata are not scanned. Exceeding a bound fails closed.
SCAN_EXCLUDED = frozenset((".git", ".hg", ".svn", "node_modules", "bower_components", "jspm_packages"))
SCAN_MAX_ENTRIES, SCAN_MAX_DEPTH, SCAN_MAX_MANIFESTS = 200000, 32, 256
NPM_FILES = ("package.json", "package-lock.json", "npm-shrinkwrap.json")


def manifest_fields(root, rel):
    """(fields, issue) for one package.json: the dependency fields it declares."""
    try:
        data = read_limited(os.path.join(root, rel), 1 << 20, "package_json")
        pkg = load_json(data, "package_json") if data is not None else {}
    except Failure as e:
        return None, {"code": "package_json_invalid", "package": rel, "detail": e.detail}
    if not isinstance(pkg, dict):
        return None, {"code": "package_json_invalid", "package": rel, "detail": f"{rel} must be an object"}
    return [f for f in DEPENDENCY_FIELDS if pkg.get(f)], None


def scan_npm_tree(root):
    """Returns (manifests {dir: fields, None if invalid}, lockfiles [rel], issues)."""
    manifests, lockfiles, issues, seen = {}, [], [], 0
    stack = [("", 0)]

    def limit(detail):
        issues.append({"code": "package_scan_limit", "package": ".", "detail": detail})

    while stack:
        rel, depth = stack.pop()
        try:
            with os.scandir(os.path.join(root, rel) if rel else root) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError as e:
            issues.append({"code": "package_scan_failed", "package": rel or ".",
                           "detail": f"directory not readable ({e.__class__.__name__})"})
            continue
        for e in entries:
            seen += 1
            if seen > SCAN_MAX_ENTRIES:
                limit(f"more than {SCAN_MAX_ENTRIES} entries; npm manifests cannot all be verified")
                return manifests, lockfiles, issues
            child = f"{rel}/{e.name}" if rel else e.name
            if e.is_symlink():
                if e.name in NPM_FILES:
                    issues.append({"code": "package_file_unsafe", "package": child, "detail": f"{child} is a symlink"})
                continue
            if e.is_dir(follow_symlinks=False):
                if e.name in SCAN_EXCLUDED:
                    continue
                if depth + 1 > SCAN_MAX_DEPTH:
                    limit(f"{child} is nested deeper than {SCAN_MAX_DEPTH} levels")
                    continue
                stack.append((child, depth + 1))
            elif e.name == "package.json":
                if len(manifests) >= SCAN_MAX_MANIFESTS:
                    limit(f"more than {SCAN_MAX_MANIFESTS} package.json files")
                    return manifests, lockfiles, issues
                fields, issue = manifest_fields(root, child)
                manifests[rel] = fields
                if issue:
                    issues.append(issue)
            elif e.name == "package-lock.json":
                lockfiles.append(child)
            elif e.name == "npm-shrinkwrap.json":
                issues.append({"code": "shrinkwrap_unsupported", "package": child,
                               "detail": "npm would prefer npm-shrinkwrap.json over the verified package-lock.json"})
    return manifests, lockfiles, issues


def unsafe_component(root, rel):
    """Whether a directory component of rel is a symlink or no directory."""
    parts = rel.split("/")[:-1]
    for i in range(len(parts)):
        try:
            info = os.lstat(os.path.join(root, *parts[:i + 1]))
        except FileNotFoundError:
            return False
        if not stat.S_ISDIR(info.st_mode):
            return True
    return False


def lock_of(directory):
    return f"{directory}/package-lock.json" if directory else "package-lock.json"


def npm_requested(profile, requires=None):
    """npm planning is active when the profile has an npm section or npm/tsc
    is declared or requested. npm itself is only a runtime requirement."""
    names = set((profile or {}).get("runtimes", {})) | set(requires or [])
    return bool((profile or {}).get("npm")) or bool(names & {"npm", "tsc"})


def tree_requirements(root, role, explicit):
    """(strict, waivable, issues): explicit lockfiles of one tree. The
    candidate is bound by its own profile. A base is bound by its own profile
    without waiver; lockfiles only the candidate profile lists are waivable."""
    if role != "base":
        return list(explicit), [], []
    try:
        own, _ = load_profile(root)
    except Failure as e:
        return list(explicit), [], [{"code": "base_profile_unreadable", "package": PROFILE_PATH, "severity": "notice",
                                     "detail": f"base test profile not usable ({e.code}); every candidate lockfile is required"}]
    strict = list(((own or {}).get("npm") or {}).get("lockfiles", []))
    return strict, [rel for rel in explicit if rel not in strict], []


def plan_tree(policy, root, role, explicit):
    """Plan and validate the npm dependencies of one tree (decision table:
    docs/M140.60-FIXES.md)."""
    strict, waivable, issues = tree_requirements(root, role, explicit)
    manifests, found, scan_issues = scan_npm_tree(root)
    issues += scan_issues
    dependency_free = not scan_issues and not any(f is None or f for f in manifests.values())
    validate, missing, waived = [], {}, []
    for rel in strict + [r for r in waivable if r not in strict]:
        if rel in validate or rel in missing:
            continue
        if unsafe_component(root, rel) or os.path.islink(os.path.join(root, rel)):
            issues.append({"code": "package_file_unsafe", "package": rel, "detail": f"{rel} or one of its directories is a symlink"})
        elif os.path.lexists(os.path.join(root, rel)):
            validate.append(rel)
        elif rel in strict:
            missing[rel] = (f"{rel} is required by the {'base' if role == 'base' else 'test'} profile (npm.lockfiles) but missing"
                            + ("; a lockfile the base profile itself requires is never waived" if role == "base" else ""))
        elif dependency_free:
            waived.append(rel)
        else:
            missing[rel] = (f"{rel} is required by the candidate profile (npm.lockfiles) and missing in the base; "
                            "the base declares npm dependencies, so it is not waived")
    unsafe = {i["package"] for i in issues if i["code"] == "package_file_unsafe"}
    validate += sorted((r for r in found if r not in validate and r not in unsafe), key=lambda r: (r.count("/"), r))
    packages, violations, digests, metas = [], [], {}, {}
    for rel in validate:
        meta = {"keys": set(), "accepted": {}}
        pkgs, found_issues, digest = analyze_lockfile(root, rel, policy, meta)
        digests[rel], metas[rel] = digest, meta
        packages += pkgs
        violations += [dict(v, lockfile=rel) for v in found_issues]
    for d, fields in sorted(manifests.items()):
        if not fields:
            continue
        # Covered by the lockfile of its own directory, or as a workspace
        # member by an ancestor lockfile that lists its path.
        ancestors = ["/".join(d.split("/")[:i]) for i in range(d.count("/") + 1)] if d else []
        covered = lock_of(d) in metas or any(
            lock_of(a) in metas and d[len(a) + 1 if a else 0:] in metas[lock_of(a)]["keys"] for a in ancestors)
        if not covered and lock_of(d) not in missing:
            missing[lock_of(d)] = (f"{d + '/' if d else ''}package.json declares {', '.join(fields)} but {lock_of(d)} is missing; "
                                   "unlocked dependencies cannot be verified or installed offline")
    issues += [{"code": "lockfile_missing", "package": rel, "detail": detail} for rel, detail in missing.items()]
    if waived:
        issues.append({"code": "base_lockfile_absent", "package": ",".join(waived), "severity": "notice",
                       "detail": "the base predates these lockfiles, its own profile does not require them and it declares "
                                 "no npm dependencies; nothing to install"})
    # tsc: top-level typescript of the profile lockfiles (default: root), and
    # only if that entry passed validation.
    tsc = next((metas[rel]["accepted"]["node_modules/typescript"]["version"]
                for rel in (strict + waivable or ["package-lock.json"])
                if rel in metas and "node_modules/typescript" in metas[rel]["accepted"]), None)
    issues = [i for n, i in enumerate(issues) if (i["code"], i["package"]) not in {(j["code"], j["package"]) for j in issues[:n]}]
    codes = {i["code"] for i in violations + issues if i.get("severity") != "notice"}
    mode = ("invalid" if codes - {"lockfile_missing"} else "unlocked" if codes else
            "locked" if validate else "dependency_free")
    return {"packages": packages, "violations": violations + issues, "digests": digests, "mode": mode, "tsc": tsc}


def plan_npm(policy, profile, trees, requires=None):
    """Single npm planning and validation path of analyze, prepare,
    preflight and run, including the lockfile-bound tsc. trees: list of
    (role, root). None when npm is not requested."""
    if not npm_requested(profile, requires):
        return None
    explicit = ((profile or {}).get("npm") or {}).get("lockfiles", [])
    plan = {"violations": [], "digests": {}, "trees": {}, "tsc": {}}
    required = {}
    for role, root in trees:
        tree = plan_tree(policy, root, role, explicit)
        for p in tree["packages"]:
            required.setdefault((p["url"], p["integrity"]), p)
        for v in tree["violations"]:
            lock = v.pop("lockfile", None)
            plan["violations"].append(dict(v, source=f"{role}:{lock or v['package']}"))
        plan["digests"].update({f"{role}:{rel}": d for rel, d in tree["digests"].items()})
        plan["trees"][role], plan["tsc"][role] = tree["mode"], tree["tsc"]
    plan["packages"] = [required[k] for k in sorted(required)]
    return plan


# --------------------------------------------------------------------------
# Versioned npm cache generations (cacache layout used by npm 11)

def store_paths(store):
    return {"npm": os.path.join(store, "npm"), "generations": os.path.join(store, "npm", "generations"),
            "objects": os.path.join(store, "npm", "objects"), "usage": os.path.join(store, "npm", "usage"),
            "staging": os.path.join(store, "npm", "staging"), "fixtures": os.path.join(store, "fixtures"),
            "lock": os.path.join(store, ".lock")}


def generation_id(packages):
    return sha256_bytes("".join(f"{p['integrity']} {p['url']}\n" for p in packages).encode())


def load_generations(store):
    gens = []
    root = store_paths(store)["generations"]
    if not os.path.isdir(root):
        return gens
    for name in sorted(os.listdir(root)):
        manifest = os.path.join(root, name, "manifest.json")
        try:
            data = read_limited(manifest, 64 << 20, "manifest")
            m = load_json(data, "manifest") if data else None
        except Failure:
            m = None
        if m and m.get("generation") == name and DIGEST.match(name):
            m["_path"] = os.path.join(root, name)
            gens.append(m)
    return gens


def select_generation(store, packages, verify=True):
    wanted = {(p["url"], p["integrity"]) for p in packages}
    candidates = []
    for m in load_generations(store):
        have = {(p["url"], p["integrity"]) for p in m.get("packages", [])}
        if wanted <= have:
            candidates.append((len(have), m["generation"], m))
    for _, _, m in sorted(candidates):
        if not verify:
            return m, []
        try:
            if tree_digest(os.path.join(m["_path"], "_cacache"))[0] == m.get("cacache_digest"):
                return m, []
        except (OSError, Failure):
            continue  # A damaged generation must not hide a verified superset.
    return None, sorted(wanted)


def missing_against(gen, packages):
    have = {(p["url"], p["integrity"]) for p in (gen or {}).get("packages", [])}
    return [p for p in packages if (p["url"], p["integrity"]) not in have]


def object_path(store, raw):
    hexd = raw.hex()
    return os.path.join(store_paths(store)["objects"], "sha512", hexd[:2], hexd[2:4], hexd[4:])


def cacache_content(root, raw):
    hexd = raw.hex()
    return os.path.join(root, "content-v2", "sha512", hexd[:2], hexd[2:4], hexd[4:])


def cacache_index(root, key):
    hexd = sha256_bytes(key.encode())
    return os.path.join(root, "index-v5", hexd[:2], hexd[2:4], hexd[4:])


def write_index(root, url, integrity, size):
    key = "make-fetch-happen:request-cache:" + url
    entry = json.dumps({"key": key, "integrity": integrity, "time": CACHE_TIME, "size": size,
                        "metadata": {"url": url, "reqHeaders": {}, "resHeaders": {}, "options": {"compress": True},
                                     "time": CACHE_TIME}}, separators=(",", ":"))
    path = cacache_index(root, key)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n" + hashlib.sha1(entry.encode()).hexdigest() + "\t" + entry)


class Source:
    """Allowlisted package source. mirror: operator supplied offline tree
    <mirror>/<host>/<path>; registry: direct HTTPS without proxies or
    credentials, redirects only to allowlisted registries."""

    def __init__(self, spec, policy):
        self.policy = policy
        self.limit = int(policy.get("max_tarball_bytes", 64 << 20))
        kind, _, value = spec.partition("=")
        if kind == "mirror" and os.path.isabs(value):
            self.kind, self.mirror = "mirror", os.path.realpath(value)
        elif spec == "registry":
            self.kind, self.mirror = "registry", None
        else:
            raise Failure("invalid_source", "use --source mirror=/abs/dir or --source registry")

    def fetch(self, url):
        if self.kind == "mirror":
            u = urllib.parse.urlsplit(url)
            rel = os.path.join(u.hostname or "", urllib.parse.unquote(u.path).lstrip("/"))
            path = os.path.realpath(os.path.join(self.mirror, rel))
            if not path.startswith(self.mirror + "/"):
                raise Failure("source_unavailable", "mirror path escapes the mirror", EXIT_NOT_READY)
            data = read_limited(path, self.limit, "tarball")
            if data is None:
                raise Failure("source_unavailable", f"mirror has no {rel}", EXIT_NOT_READY)
            return data
        allowed = self.policy.get("registries", [])

        class Redirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                if not any(newurl.startswith(r) for r in allowed):
                    raise Failure("registry_not_allowed", "redirect to an unauthorized source")
                return super().redirect_request(req, fp, code, msg, headers, newurl)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), Redirect)
        request = urllib.request.Request(url, headers={"User-Agent": "roadmapper-test-environment/1", "Accept": "*/*"})
        try:
            with opener.open(request, timeout=60) as response:
                data = response.read(self.limit + 1)
        except Failure:
            raise
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise Failure("source_unavailable", f"download failed: {e.__class__.__name__}", EXIT_NOT_READY)
        if len(data) > self.limit:
            raise Failure("tarball_too_large", "tarball exceeds max_tarball_bytes")
        return data


class StoreLock:
    def __init__(self, store):
        os.makedirs(store, mode=0o755, exist_ok=True)
        self.fd = os.open(store_paths(store)["lock"], os.O_CREAT | os.O_RDWR | os.O_CLOEXEC, 0o600)

    def __enter__(self):
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def touch_usage(store, generation):
    usage = store_paths(store)["usage"]
    os.makedirs(usage, exist_ok=True)
    with open(os.path.join(usage, generation), "w") as f:
        f.write(now() + "\n")


def build_generation(store, packages, source, policy, report):
    paths = store_paths(store)
    gen = generation_id(packages)
    final = os.path.join(paths["generations"], gen)
    for key in ("generations", "staging"):
        os.makedirs(paths[key], exist_ok=True)
    if os.path.isdir(final):
        manifest = load_json(read_limited(os.path.join(final, "manifest.json"), 64 << 20, "manifest") or b"{}", "manifest")
        try:
            intact = tree_digest(os.path.join(final, "_cacache"))[0] == manifest.get("cacache_digest")
        except (Failure, OSError):
            intact = False
        if intact:
            report["reused"] += len(packages)
            return gen
        # Invalidate a changed generation: move it out of the selectable set
        # before rebuilding it from verified pool objects or the source.
        quarantine = tempfile.mkdtemp(prefix="quarantine-", dir=paths["staging"])
        os.chmod(final, 0o700)
        os.rename(final, os.path.join(quarantine, gen))
        unseal_remove(quarantine)
        report["invalidated"] = gen
    staging = tempfile.mkdtemp(prefix="gen-", dir=paths["staging"])
    try:
        cache = os.path.join(staging, "_cacache")
        total, entries = 0, []
        for p in packages:
            raw = sri_sha512(p["integrity"])
            pooled = object_path(store, raw)
            data = None
            if os.path.isfile(pooled):
                data = read_limited(pooled, int(policy.get("max_tarball_bytes", 64 << 20)), "object")
                if hashlib.sha512(data).digest() != raw:
                    os.chmod(pooled, 0o600)
                    os.unlink(pooled)  # corrupted pool object, fetch again
                    data = None
                else:
                    report["reused"] += 1
            if data is None:
                if source is None:
                    raise Failure("cache_missing", f"{p['name']}@{p['version']} is not cached and no source was given", EXIT_NOT_READY)
                data = source.fetch(p["url"])
                if hashlib.sha512(data).digest() != raw:
                    raise Failure("integrity_mismatch", f"{p['name']}@{p['version']}: downloaded bytes do not match the lockfile integrity")
                os.makedirs(os.path.dirname(pooled), exist_ok=True)
                tmp = pooled + ".tmp-" + str(os.getpid())
                with open(tmp, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                os.chmod(tmp, 0o444)
                os.replace(tmp, pooled)
                report["fetched"] += 1
            target = cacache_content(cache, raw)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if not os.path.exists(target):
                with open(target, "wb") as f:
                    f.write(data)
            write_index(cache, p["url"], p["integrity"], len(data))
            total += len(data)
            entries.append({"name": p["name"], "version": p["version"], "url": p["url"], "integrity": p["integrity"], "size": len(data)})
            if total > int(policy.get("max_generation_bytes", 1 << 30)):
                raise Failure("generation_too_large", "cache generation exceeds max_generation_bytes")
        os.makedirs(cache, exist_ok=True)
        digest, _, _ = tree_digest(cache)
        manifest = {"format": FORMAT, "generation": gen, "created_at": now(), "policy_sha256": policy["_sha256"],
                    "cacache_digest": digest, "bytes": total, "packages": entries}
        with open(os.path.join(staging, "manifest.json"), "wb") as f:
            f.write(json.dumps(manifest, indent=1, sort_keys=True).encode())
        report["created"] = publish(staging, final)
        return gen
    finally:
        if os.path.exists(staging):
            unseal_remove(staging)


# --------------------------------------------------------------------------
# Fixtures

def fixture_dir(store, f):
    return os.path.join(store_paths(store)["fixtures"], f["name"], f["version"], f["sha256"])


def policy_fixture(policy, name, version):
    for f in policy.get("fixtures", []):
        if f["name"] == name and f["version"] == version:
            return f
    return None


def fixture_authorized(f, project):
    return bool(f.get("shared")) or (project is not None and project in f.get("projects", []))


# Use the existing authorized, sealed fixture store and its single writer.
# The operator supplies a preverified module cache or a wheel-only directory.
# A generation covers the exact union of the selected trees' lockfile bytes.
def offline_generations(profile, trees, requires=None):
    for language, paths in sorted(profile.get("offline", {}).items()):
        if requires is not None and language not in requires:
            continue
        hashes = set()
        locks = []
        for role, root in trees:
            for path in paths:
                if unsafe_component(root, path):
                    raise Failure("invalid_lockfile", f"{language} unsafe lockfile path")
                data = read_limited(os.path.join(root, path), 8 << 20, "lockfile")
                if data is None and role == "base":
                    continue
                if not data:
                    raise Failure("invalid_lockfile", f"{language} lockfile missing")
                hashes.add(sha256_bytes(data))
                locks.append(data.decode("utf-8", errors="replace"))
        yield language, sha256_bytes(canonical(sorted(hashes))), locks


def offline_fixture(policy, language, generation, project):
    approved = policy_fixture(policy, "offline-" + language, generation)
    if not approved:
        raise Failure("generation_not_approved", f"{language} generation {generation} needs an approved local source", EXIT_NOT_READY)
    if not fixture_authorized(approved, project):
        raise Failure("fixture_foreign_project", f"{language} generation is not authorized for this project")
    return approved


def check_offline_data(language, path, digest, locks):
    if not os.path.isdir(path) or os.path.islink(path):
        raise Failure("cache_missing", f"{language} generation missing", EXIT_NOT_READY)
    if tree_digest(path)[0] != digest:
        raise Failure("cache_digest_mismatch", f"{language} generation differs from policy")
    if language == "python":
        with os.scandir(path) as entries:
            wheels = list(entries)
        if not wheels or any(not f.is_file(follow_symlinks=False) or not f.name.endswith(".whl") for f in wheels):
            raise Failure("invalid_wheelhouse", "only wheel files are permitted")
        available = {file_sha256(f.path) for f in wheels}
        for lock in locks:
            for line in lock.replace("\\\n", " ").splitlines():
                line = line.partition("#")[0].strip()
                if not line:
                    continue
                if not re.fullmatch(r"[a-zA-Z0-9._-]+==[a-zA-Z0-9.+!_-]+(\s+--hash=sha256:[a-f0-9]{64})+", line):
                    raise Failure("invalid_lockfile", "expected pinned wheel requirements with sha256 hashes")
                if not available.intersection(re.findall(r"sha256:([a-f0-9]{64})", line)):
                    raise Failure("cache_missing", "required wheel hash is unavailable", EXIT_NOT_READY)
    else:
        for lock in locks:
            for line in lock.splitlines():
                if not line.strip():
                    continue
                match = re.fullmatch(r"([a-zA-Z0-9._~/-]+) (v[a-zA-Z0-9.+_-]+)(/go.mod)? (h1:[a-zA-Z0-9+/]{43}=)", line)
                if not match or any(part in ("", ".", "..") for part in match[1].split("/")):
                    raise Failure("invalid_lockfile", "invalid go.sum entry")
                module, version, mod, expected = match.groups()
                def escape(value):
                    return re.sub("[A-Z]", lambda m: "!" + m[0].lower(), value)
                prefix = os.path.join(path, "cache", "download", escape(module), "@v", escape(version))
                data = read_limited(prefix + (".mod" if mod else ".ziphash"), 8 << 20, "module")
                if not data:
                    raise Failure("cache_missing", "required Go module missing", EXIT_NOT_READY)
                if mod:
                    hashed = hashlib.sha256((sha256_bytes(data) + "  go.mod\n").encode()).digest()
                    actual = "h1:" + base64.b64encode(hashed).decode()
                else:
                    actual = data.decode("ascii", errors="replace").strip()
                    if not os.path.isdir(os.path.join(path, escape(module) + "@" + escape(version))):
                        raise Failure("cache_missing", "unpacked Go module missing", EXIT_NOT_READY)
                if expected != actual:
                    raise Failure("cache_digest_mismatch", "module differs from go.sum")


def prepare_fixture(store, f, report):
    target = fixture_dir(store, f)
    if os.path.isdir(target):
        digest, _, _ = tree_digest(os.path.join(target, "data"))
        if digest == f["sha256"]:
            report["fixtures_reused"].append(f["name"])
            return
        raise Failure("fixture_digest_mismatch", f"published fixture {f['name']} changed", EXIT_INFRA)
    source = f["source"]
    if not os.path.isdir(source) or os.path.islink(source):
        raise Failure("fixture_source_missing", f"fixture source for {f['name']} is unavailable", EXIT_NOT_READY)
    digest, _, _ = tree_digest(source)
    if digest != f["sha256"]:
        raise Failure("fixture_digest_mismatch", f"fixture {f['name']} source digest {digest[:12]} differs from the bound sha256")
    staging_root = store_paths(store)["staging"]
    os.makedirs(staging_root, exist_ok=True)
    staging = tempfile.mkdtemp(prefix="fixture-", dir=staging_root)
    try:
        copy_tree(source, os.path.join(staging, "data"), allow_symlinks=False)
        if tree_digest(os.path.join(staging, "data"))[0] != f["sha256"]:
            raise Failure("fixture_digest_mismatch", f"fixture {f['name']} changed while copying", EXIT_INFRA)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        publish(staging, target)
        report["fixtures_created"].append(f["name"])
    finally:
        if os.path.exists(staging):
            unseal_remove(staging)


# --------------------------------------------------------------------------
# Copying untrusted trees

def copy_tree(source, target, allow_symlinks=True, exclude_top=(), budget=None):
    budget = budget if budget is not None else {"bytes": 4 << 30, "files": 400000}
    os.makedirs(target, mode=0o700)

    def walk(src, dst, rel):
        with os.scandir(src) as it:
            entries = sorted(it, key=lambda e: e.name)
        for entry in entries:
            if not rel and entry.name in exclude_top:
                continue
            child = f"{rel}/{entry.name}" if rel else entry.name
            info = entry.stat(follow_symlinks=False)
            out = os.path.join(dst, entry.name)
            budget["files"] -= 1
            if budget["files"] < 0:
                raise Failure("invalid_export", "too many files")
            if stat.S_ISDIR(info.st_mode):
                os.mkdir(out, 0o700)
                walk(entry.path, out, child)
            elif stat.S_ISREG(info.st_mode):
                budget["bytes"] -= info.st_size
                if budget["bytes"] < 0:
                    raise Failure("invalid_export", "tree exceeds the copy budget")
                fd = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
                with os.fdopen(fd, "rb") as fin, open(out, "xb") as fout:
                    shutil.copyfileobj(fin, fout, 1 << 20)
                os.chmod(out, 0o700 if info.st_mode & (stat.S_IXUSR if exclude_top else 0o111) else 0o600)
            elif stat.S_ISLNK(info.st_mode) and allow_symlinks:
                # The manager never follows links (lstat/readlink only); a
                # relative link must stay lexically inside the copied tree.
                link = os.readlink(entry.path)
                if os.path.isabs(link) or not os.path.normpath(os.path.join("/r", os.path.dirname(child), link)).startswith("/r/"):
                    raise Failure("invalid_export", f"symlink leaves the tree: {child}")
                os.symlink(link, out)
            else:
                raise Failure("invalid_export", f"unsupported file type: {child}")
    walk(source, target, "")


# --------------------------------------------------------------------------
# Runtimes and isolation

def path_writable_by_caller(path):
    while True:
        if os.access(path, os.W_OK, follow_symlinks=False) and not path.startswith(("/proc/", "/tmp/")):
            return path
        parent = os.path.dirname(path)
        if parent == path:
            return None
        path = parent


def version_matches(spec, actual):
    if spec == "any":
        return True
    if not actual:
        return False
    want, have = spec.split("."), re.split(r"[.+-]", actual)
    return have[:len(want)] == want


def check_runtime(name, spec, runtime, trusted):
    item = {"kind": "runtime", "name": name, "required": spec}
    if runtime is None:
        return dict(item, status="unauthorized", reason="runtime_not_declared",
                    action=f"Operator: declare an approved runtime bundle '{name}' in the test environment policy.")
    path = runtime["path"]
    try:
        info = os.stat(path)
    except OSError:
        return dict(item, status="unavailable", reason="runtime_missing",
                    action=f"Operator: install the {name} runtime bundle at {runtime.get('bundle') or path}.")
    if not stat.S_ISREG(info.st_mode) or not os.access(path, os.X_OK):
        return dict(item, status="unavailable", reason="runtime_not_executable", action=f"Operator: repair {path}.")
    if trusted and path_writable_by_caller(path):
        return dict(item, status="invalid", reason="runtime_writable",
                    action="Operator: runtime bundles must be read-only for the agent and runner accounts.")
    if runtime.get("sha256") and file_sha256(path) != runtime["sha256"]:
        return dict(item, status="invalid", reason="runtime_digest_mismatch",
                    action=f"Operator: {path} differs from the approved digest; reinstall the bundle.")
    try:
        out = subprocess.run([path] + list(runtime.get("version_args", ["--version"])), stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=30, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/nonexistent"})
        text = (out.stdout + out.stderr).decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired):
        return dict(item, status="unavailable", reason="runtime_failed", action=f"Operator: {name} does not start on this host.")
    match = re.search(runtime.get("version_pattern", r"v?(\d+(?:\.\d+)*)"), text)
    version = match.group(1) if match else None
    item["version"] = version
    if out.returncode != 0 or not version:
        return dict(item, status="unavailable", reason="runtime_failed", action=f"Operator: {name} does not report a version.")
    if not version_matches(spec, version):
        return dict(item, status="unavailable", reason="runtime_version",
                    action=f"Operator: provide {name} {spec}.x as an approved bundle (found {version}).")
    return dict(item, status="ready", sha256=runtime.get("sha256") or file_sha256(path))


def proc_status():
    values = {}
    try:
        with open("/proc/self/status") as f:
            for line in f:
                k, _, v = line.partition(":")
                values[k] = v.strip()
    except OSError:
        pass
    return values


def isolation_probe(requested="auto"):
    """Determine how the runner isolates tests. bwrap: fresh user, mount,
    PID and network namespaces with private loopback (sockets usable).
    inherited: the caller already runs in a verified offline sandbox."""
    if os.geteuid() == 0:
        return {"mode": "unavailable", "sockets": False, "reason": "root_refused"}
    if requested in ("auto", "bwrap") and os.access("/usr/bin/bwrap", os.X_OK) and os.access("/usr/bin/setpriv", os.X_OK):
        try:
            probe = subprocess.run(["/usr/bin/setpriv", "--no-new-privs", "/usr/bin/bwrap", "--unshare-all", "--unshare-net",
                                    "--die-with-parent", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
                                    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc",
                                    "--dev", "/dev", "--", "/usr/bin/true"], capture_output=True, timeout=20,
                                   env={"PATH": "/usr/bin:/bin"})
            if probe.returncode == 0:
                return {"mode": "bwrap", "sockets": True}
        except (OSError, subprocess.TimeoutExpired):
            pass
        if requested == "bwrap":
            return {"mode": "unavailable", "sockets": False, "reason": "namespace_unavailable"}
    if requested == "bwrap":
        return {"mode": "unavailable", "sockets": False, "reason": "bwrap_missing"}
    status = proc_status()
    if status.get("NoNewPrivs") != "1" or not re.fullmatch(r"0+", status.get("CapEff", "x")) or os.path.exists("/run/credentials"):
        return {"mode": "unavailable", "sockets": False, "reason": "namespace_unavailable"}
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.close()
        sockets = True
    except PermissionError:
        sockets = False
    except OSError:
        sockets = False
    if sockets:
        try:
            with open("/proc/net/dev") as f:
                interfaces = {line.split(":")[0].strip() for line in f.readlines()[2:]}
        except OSError:
            interfaces = {"unknown"}
        if interfaces - {"lo"}:
            return {"mode": "unavailable", "sockets": False, "reason": "network_not_isolated"}
    return {"mode": "inherited", "sockets": sockets, **({} if sockets else {"reason": "sockets_denied"})}


# --------------------------------------------------------------------------
# Preflight

def npm_action(code):
    if code in ("registry_not_allowed", "lifecycle_script"):
        return "Operator: authorize the source in the policy, or Candidate: change the lockfile in a new CODE revision."
    if code == "lockfile_missing":
        return ("Candidate: commit the package-lock.json for the declared dependencies (npm install --package-lock-only) "
                "or remove them, or correct npm.lockfiles, in a new CODE revision.")
    if code in ("package_json_invalid", "package_file_unsafe", "shrinkwrap_unsupported"):
        return "Candidate: correct the npm manifest (regular package.json/package-lock.json, no npm-shrinkwrap.json) in a new CODE revision."
    if code in ("package_scan_limit", "package_scan_failed"):
        return "Candidate: reduce or correct the tree (bounded npm manifest discovery) in a new CODE revision."
    if code == "base_lockfile_absent":
        return "None: the base is dependency-free; the candidate lockfile is verified."
    if code == "base_profile_unreadable":
        return "None: every candidate lockfile is required in the base."
    return "Candidate: correct the lockfile in a new CODE revision."


def effective_profile(candidate, plan_runtimes):
    profile, _ = load_profile(candidate)
    if plan_runtimes is None:
        return profile
    # A released package may add mandatory tools without writing a profile to
    # the checkout. Preserve repository versions, fixtures and cache rules.
    names = plan_runtimes.split(",")
    if len(set(names)) != len(names) or not set(names) <= set(CORE_RUNTIMES + ("blender", "openblas")):
        raise Failure("invalid_requirements", "invalid or duplicate plan runtime")
    profile = profile or {"version": FORMAT}
    runtimes = profile.setdefault("runtimes", {})
    for name in names:
        runtimes.setdefault(name, "lockfile" if name == "tsc" else "any")
    profile["optional"] = [name for name in profile.get("optional", []) if name not in names]
    profile["_sha256"] = sha256_bytes(canonical(profile))
    return profile


def preflight(policy, candidate, base=None, role="CODE", executor="unknown", project=None, requires=None,
              isolation="auto", trusted=False, target="candidate", plan_runtimes=None, package=False):
    report = {"format": FORMAT, "status": "ready", "role": role, "executor": executor, "checked_at": now(),
              "policy_sha256": policy.get("_sha256"), "items": []}
    items = report["items"]
    profile = effective_profile(candidate, plan_runtimes)
    if profile is None:
        report.update(status="ready", profile=None, summary="No test profile declared; no mandatory test toolchain.")
        return report, None
    report["profile_sha256"] = profile["_sha256"]
    optional = set(profile.get("optional", []))
    runtimes = dict(profile.get("runtimes", {}))
    if requires is not None:
        # A package client may select optional tools but cannot drop mandatory
        # repository tools or add tools outside the bound profile and plan.
        if package or plan_runtimes:
            requires = sorted(set(requires) | (set(runtimes) - optional))
            unknown = [r for r in requires if r not in runtimes]
        else:
            unknown = [r for r in requires if r not in runtimes and r not in policy.get("runtimes", {}) and r != "tsc"]
        if unknown:
            raise Failure("invalid_requirements", f"requested runtimes are not declared: {', '.join(unknown)}")
        runtimes = {r: runtimes.get(r, "any") for r in requires}
        optional = set()
    trees = [("candidate", candidate)] + ([("base", base)] if base else [])
    bound_trees = trees
    if requires is not None:
        trees = [(target, base if target == "base" else candidate)]
    iso = isolation_probe("bwrap" if trusted else isolation)
    report["isolation"] = iso
    items.append({"kind": "isolation", "name": "runner", "status": "ready" if iso["mode"] != "unavailable" else "unavailable",
                  "mode": iso["mode"], "sockets": iso["sockets"], **({"reason": iso["reason"]} if iso["mode"] == "unavailable" else {}),
                  **({"action": "Operator: enable unprivileged user namespaces (bubblewrap) for the common runner on this host."}
                     if iso["mode"] == "unavailable" else {})})
    plan = plan_npm(policy, profile, trees, requires)
    for name, spec in sorted(runtimes.items()):
        mandatory = name not in optional
        if name == "tsc":
            # Only a typescript entry that passed lockfile validation counts.
            version = (plan or {}).get("tsc", {}).get(trees[0][0])
            ok = version is not None and (spec in ("lockfile", "any") or version_matches(spec, version))
            items.append({"kind": "runtime", "name": "tsc", "required": spec, "mandatory": mandatory, "source": "lockfile",
                          "status": "ready" if ok else "invalid", "version": version,
                          **({} if ok else {"reason": "tsc_not_locked", "action": "Candidate: lock typescript with registry source "
                                            "and sha512 integrity in a validated package-lock.json (new CODE revision)."})})
            continue
        runtime = policy.get("runtimes", {}).get(name)
        item = check_runtime(name, spec, runtime, trusted)
        item["mandatory"] = mandatory
        if item["status"] == "ready" and runtime and runtime.get("needs_sockets") and not iso["sockets"]:
            item.update(status="unavailable", reason="sockets_denied",
                        action="Run this check through the common isolated runner with private loopback; the model tool sandbox cannot host services.")
        if item["status"] == "ready" and trusted and runtime and not runtime.get("smoke"):
            builtins = {
                "node": "node -e 'if (6*7 !== 42) process.exit(1)'",
                "npm": """set -eu
printf '%s' '{"name":"probe","version":"1.0.0"}' > package.json
printf '%s' '{"lockfileVersion":3,"packages":{}}' > package-lock.json
npm ci --offline --ignore-scripts --no-audit --no-fund""",
                "python": """python3 -I -B -c 'import tempfile, pathlib; f=tempfile.TemporaryFile(); f.write(b"ok"); f.close()'""",
            }
            if name in builtins:
                runtime = dict(runtime, smoke=builtins[name])
            elif name in ("go", "chromium", "postgresql"):
                item.update(status="unavailable", reason="smoke_missing",
                            action=f"Operator: install the {name} functional probe in the runtime policy.")
        if item["status"] == "ready" and runtime and runtime.get("smoke"):
            # Presence and version are not readiness: the declared functional
            # probe must pass in the same isolation the runner uses.
            if iso["mode"] == "unavailable":
                item.update(status="unavailable", reason="runtime_unverified",
                            action="Operator: the functional probe needs the runner isolation; see the isolation item.")
            else:
                code, tail = smoke_runtime(policy, item, runtime, iso)
                item["smoke"] = {"exit": code}
                if code != 0:
                    item.update(status="unavailable", reason="runtime_unusable", smoke={"exit": code, "output": tail},
                                action=f"Operator: {name} is installed but its functional probe failed in the runner "
                                       f"(exit {code}); repair the bundle or its service dependencies.")
        items.append(item)
    if plan is not None:
        packages, violations, plans = plan["packages"], plan["violations"], plan["trees"]
        report["lockfiles"] = plan["digests"]
        report["npm_trees"] = plans
        blocking = [v for v in violations if v.get("severity") != "notice"]
        for v in violations:
            items.append({"kind": "npm", "name": v["package"], "status": "notice" if v.get("severity") == "notice" else "invalid",
                          "reason": v["code"], "detail": v["detail"], "source": v["source"], "mandatory": "npm" not in optional,
                          "action": npm_action(v["code"])})
        for role, mode in sorted(plans.items()):
            if mode == "dependency_free":
                items.append({"kind": "npm", "name": "dependencies", "source": role, "status": "ready", "mode": mode,
                              "mandatory": "npm" not in optional, "detail": "no npm dependencies declared; no lockfile or offline cache needed"})
        gen, missing = (None, []) if blocking or not packages else select_generation(policy["store"], packages)
        if not blocking and not packages:
            # Nothing to install from a registry: no cache generation is
            # required (dependency-free tree or lockfile without registry
            # packages). The runner provides an empty private cache.
            report["npm"] = {"generation": None, "packages": 0}
            if any(mode != "dependency_free" for mode in plans.values()):
                items.append({"kind": "npm", "name": "offline-cache", "status": "ready", "mandatory": "npm" not in optional,
                              "generation": None, "packages": 0})
        elif not blocking:
            if gen and trusted and path_writable_by_caller(os.path.join(gen["_path"], "_cacache")):
                items.append({"kind": "npm", "name": "offline-cache", "status": "invalid", "reason": "cache_writable",
                              "mandatory": "npm" not in optional, "action": "Operator: publish a read-only npm generation."})
            elif gen:
                report["npm"] = {"generation": gen["generation"], "path": os.path.join(gen["_path"], "_cacache"),
                                 "cacache_digest": gen["cacache_digest"], "packages": len(packages)}
                items.append({"kind": "npm", "name": "offline-cache", "status": "ready", "mandatory": "npm" not in optional,
                              "generation": gen["generation"], "packages": len(packages)})
            else:
                latest = max(load_generations(policy["store"]), key=lambda m: m.get("created_at", ""), default=None)
                diff = missing_against(latest, packages)
                report["npm"] = {"generation": None, "missing": [f"{p['name']}@{p['version']}" for p in diff][:64], "packages": len(packages)}
                items.append({"kind": "npm", "name": "offline-cache", "status": "missing", "reason": "cache_missing",
                              "mandatory": "npm" not in optional, "missing": len(diff),
                              "action": "Preparation: run 'test-environment prepare' for this candidate (controlled, allowlisted, hash-bound)."})
    for language, generation, locks in offline_generations(profile, bound_trees, requires):
        item = {"kind": "cache", "name": language, "generation": generation, "mandatory": language not in optional}
        try:
            approved = offline_fixture(policy, language, generation, project)
            path = os.path.join(fixture_dir(policy["store"], approved), "data")
            check_offline_data(language, path, approved["sha256"], locks)
            if trusted and path_writable_by_caller(path):
                raise Failure("cache_writable", "agent must have read-only access")
            item.update(status="ready", path=path, sha256=approved["sha256"])
        except Failure as error:
            item.update(status="unavailable", reason=error.code,
                        action=f"Preparation: verify project approval and prepare the local {language} generation {generation}.")
        items.append(item)
    for f in profile.get("fixtures", []):
        key = "fixture:" + f["name"]
        item = {"kind": "fixture", "name": f["name"], "version": f["version"], "mandatory": key not in optional}
        approved = policy_fixture(policy, f["name"], f["version"])
        if approved is None or approved["sha256"] != f["sha256"]:
            item.update(status="unauthorized", reason="fixture_not_approved",
                        action="Operator: approve this fixture version and digest in the policy.")
        elif not fixture_authorized(approved, project):
            item.update(status="unauthorized", reason="fixture_foreign_project",
                        action="Operator: the fixture is not authorized for this project.")
        else:
            path = os.path.join(fixture_dir(policy["store"], approved), "data")
            if not os.path.isdir(path):
                item.update(status="missing", reason="fixture_missing", action="Preparation: run 'test-environment prepare' to publish the fixture.")
            elif trusted and path_writable_by_caller(path):
                item.update(status="invalid", reason="cache_writable", action="Operator: publish a read-only fixture.")
            elif tree_digest(path)[0] != f["sha256"]:
                item.update(status="invalid", reason="fixture_digest_mismatch", action="Operator: republish the fixture; the store copy changed.")
            else:
                item.update(status="ready", path=path, sha256=f["sha256"])
        items.append(item)
    for check in profile.get("manual_checks", []):
        items.append({"kind": "manual", "name": check, "status": "manual", "mandatory": False,
                      "action": "Operator: human judgment, not part of the automated runner."})
    for check in profile.get("external_checks", []):
        items.append({"kind": "external", "name": check, "status": "external", "mandatory": False,
                      "action": "Operator: requires a live or external system; not available offline."})
    blocking = [i for i in items if i.get("mandatory", True) and i["status"] not in ("ready", "notice", "manual", "external")]
    if any(i["status"] == "invalid" and i["kind"] in ("npm",) for i in blocking):
        report["status"] = "invalid"
    elif blocking:
        report["status"] = "not_ready"
    parts = []
    for i in blocking[:6]:
        parts.append(f"{i['kind']} {i['name']}: {i.get('reason', i['status'])}")
    if len(blocking) > 6:
        parts.append(f"+{len(blocking) - 6} more")
    report["summary"] = ("Test environment ready." if not blocking else
                         f"Test environment {report['status']}: " + "; ".join(parts))[:400]
    return report, profile


# --------------------------------------------------------------------------
# Runner

def runner_env(policy, report, home, tmp, cache, etc):
    env = {"HOME": home, "TMPDIR": tmp, "LANG": "C.UTF-8", "USER": "roadmapper-test",
           "npm_config_cache": cache, "npm_config_offline": "true", "npm_config_ignore_scripts": "true",
           "npm_config_audit": "false", "npm_config_fund": "false", "npm_config_update_notifier": "false",
           "npm_config_userconfig": os.path.join(etc, "npmrc-user"), "npm_config_globalconfig": os.path.join(etc, "npmrc-global"),
           "PYTHONDONTWRITEBYTECODE": "1", "GOTOOLCHAIN": "local", "GOPROXY": "off", "GOSUMDB": "off",
           "GOFLAGS": "-modcacherw", "GOCACHE": os.path.join(tmp, "go-build"), "GOPATH": os.path.join(tmp, "go"),
           "ROADMAP_TEST_OUTPUT": os.path.join(tmp, "output"), "CI": "1"}
    path = []
    for item in report["items"]:
        if item["kind"] == "runtime" and item["status"] == "ready" and item["name"] in policy.get("runtimes", {}):
            spec = policy["runtimes"][item["name"]]
            path += spec.get("path_dirs", [])
            env.update({k: str(v) for k, v in spec.get("env", {}).items()})
        if item["kind"] == "cache" and item["status"] == "ready":
            if item["name"] == "go":
                env["GOMODCACHE"] = item["path"]
            else:
                env.update(PIP_NO_INDEX="1", PIP_FIND_LINKS=item["path"], PIP_ONLY_BINARY=":all:", PIP_REQUIRE_HASHES="1")
        if item["kind"] == "fixture" and item["status"] == "ready":
            env["ROADMAP_FIXTURE_" + re.sub(r"[^A-Z0-9]", "_", item["name"].upper())] = item["path"]
    env["PATH"] = ":".join(dict.fromkeys(path + ["/usr/bin", "/bin"]))
    return env


def bwrap_command(policy, report, work, source_dir):
    binds = []
    for item in report["items"]:
        if item["kind"] == "runtime" and item["status"] == "ready" and item["name"] in policy.get("runtimes", {}):
            spec = policy["runtimes"][item["name"]]
            for d in [spec.get("bundle")] + spec.get("path_dirs", []):
                if d and os.path.isdir(d) and not d.startswith("/usr/bin") and not d.startswith("/usr/lib/") and d not in binds:
                    binds.append(d)
        if item["kind"] in ("fixture", "cache") and item["status"] == "ready":
            binds.append(item["path"])
    args = ["/usr/bin/setpriv", "--no-new-privs", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--unshare-net",
            "--unshare-pid", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
            "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    for d in ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/etc/fonts", "/etc/ssl/openssl.cnf"]:
        if os.path.exists(d):
            args += ["--ro-bind", d, d]
    for d in binds:
        args += ["--ro-bind", d, d]
    for name in ("passwd", "group", "hosts"):
        args += ["--ro-bind", os.path.join(work, "etc", name), "/etc/" + name]
    # The private TMPDIR is also visible at a short fixed path (BL-660).
    args += ["--bind", work, work, "--bind", os.path.join(work, "tmp"), SANDBOX_TMP, "--remount-ro", "/", "--chdir", source_dir]
    return args


# BL-660 / M10.70: Unix socket paths are limited to 107 bytes. The agent's job
# spool makes the private work directory about 120 characters long, so a test
# that puts PostgreSQL or another service socket into $TMPDIR failed with
# EINVAL/"too long". Every isolated execution (test run and runtime probe, all
# roles and executors) therefore gets a short private TMPDIR:
# - bwrap: the same private work/tmp directory, bound at SANDBOX_TMP inside
#   the private /tmp tmpfs. Nothing else becomes visible or writable.
# - inherited isolation: a fresh 0700 directory below /tmp, removed with the
#   work directory.
SANDBOX_TMP = "/tmp/rt"
SHORT_TMP_LIMIT = 40


def short_tmp(tmp, mode):
    """Return (TMPDIR seen by the isolated script, extra directory to remove)."""
    if mode == "bwrap":
        return SANDBOX_TMP, None
    if len(tmp) <= SHORT_TMP_LIMIT:
        return tmp, None
    short = tempfile.mkdtemp(prefix="rmt.", dir="/tmp")  # 0700, private to this execution
    os.makedirs(os.path.join(short, "output"), mode=0o700)
    return short, short


def private_dirs(work):
    """Disposable HOME, TMPDIR, output and identity files of one isolated execution."""
    home, tmp, etc = os.path.join(work, "home"), os.path.join(work, "tmp"), os.path.join(work, "etc")
    for d in (home, tmp, os.path.join(tmp, "output"), etc):
        os.makedirs(d, mode=0o700, exist_ok=True)
    uid, gid = os.getuid(), os.getgid()
    for name, text in (("passwd", f"roadmapper-test:x:{uid}:{gid}:test:{home}:/bin/bash\n"),
                       ("group", f"roadmapper-test:x:{gid}:\n"), ("hosts", "127.0.0.1 localhost\n::1 localhost\n"),
                       ("npmrc-user", ""), ("npmrc-global", "")):
        with open(os.path.join(etc, name), "w") as f:
            f.write(text)
    return home, tmp, etc


def isolated_command(policy, report, work, cwd, env, mode):
    """Same isolation for test runs and functional runtime probes."""
    command = ["/bin/bash", "--noprofile", "--norc", "-s"]
    if mode != "bwrap":
        return command, env
    prefix = bwrap_command(policy, report, work, cwd)
    at = prefix.index("--clearenv") + 1
    for k, v in env.items():
        prefix[at:at] = ["--setenv", k, v]
    return prefix + ["--"] + command, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}


SMOKE_GRACE_SECONDS = 5


def stop_group(proc, grace):
    """Stop the probe's whole process group: SIGTERM first so the probe's own
    cleanup (and a service's clean shutdown) can run, SIGKILL after grace.
    Only the group created for this probe is signalled, never a PID read
    from a file. Services must stay in this group (no daemonizing)."""
    for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, 5)):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            proc.wait(timeout=wait)
            if sig == signal.SIGKILL:
                return
        except subprocess.TimeoutExpired:
            pass
    proc.wait()


def smoke_runtime(policy, item, runtime, iso):
    """Run the policy's functional probe for one runtime (e.g. start postgres on
    a private Unix socket and SELECT 1; headless Chromium page) in a private
    directory with the runner isolation. Returns (exit, sanitized tail).

    Lifecycle is owned by this supervisor: the probe runs in its own process
    group, which is always stopped (TERM, then KILL) on success, failure and
    timeout. Without bwrap the short Unix socket directory comes from here
    (ROADMAP_SOCKET_DIR below /tmp) and is removed here, so a probe killed
    before its trap leaves no socket behind; under bwrap the probe's /tmp is
    a private tmpfs that ends with the PID namespace."""
    work = tempfile.mkdtemp(prefix="rm-smoke-", dir=os.environ.get("TMPDIR") or "/tmp")
    os.chmod(work, 0o700)
    sockets, short, code, output = None, None, EXIT_INFRA, b""
    try:
        home, tmp, etc = private_dirs(work)
        cache = os.path.join(work, "npm-cache")
        os.makedirs(cache, mode=0o700)
        report = {"items": [dict(item, status="ready")]}
        visible, short = short_tmp(tmp, iso["mode"])
        env = runner_env(policy, report, home, visible, cache, etc)
        if iso["mode"] != "bwrap":
            sockets = tempfile.mkdtemp(prefix="rmpg.", dir="/tmp")  # 0700, short path
            env["ROADMAP_SOCKET_DIR"] = sockets
        command, popen_env = isolated_command(policy, report, work, tmp, env, iso["mode"])
        proc = subprocess.Popen(command, cwd=tmp, env=popen_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, start_new_session=True)
        try:
            output, _ = proc.communicate(runtime["smoke"].encode(), timeout=int(runtime.get("smoke_timeout_seconds", 60)))
            code = proc.returncode
        except subprocess.TimeoutExpired:
            code = EXIT_TIMEOUT
        finally:
            stop_group(proc, SMOKE_GRACE_SECONDS if code == EXIT_TIMEOUT else 0)  # no probe service outlives the check
        if code == EXIT_TIMEOUT:
            try:  # diagnostics the probe printed while stopping; bounded
                output = (proc.communicate(timeout=2)[0] or b"") + f"\nprobe timeout after {runtime.get('smoke_timeout_seconds', 60)} s".encode()
            except (subprocess.TimeoutExpired, ValueError, OSError):
                output = b"probe timeout"
    except OSError:
        code = EXIT_INFRA
    finally:
        if sockets:
            unseal_remove(sockets)
        if short:
            unseal_remove(short)
        unseal_remove(work)
    # Sanitized end of the probe output (e.g. the last PostgreSQL log lines).
    tail = re.sub(r"[^A-Za-z0-9 _.,:;@/()+=-]", " ", output[-1200:].decode("utf-8", "replace"))
    tail = re.sub(r" {2,}", " ", tail).strip()[-400:]
    return code, tail


def captured_stream(stream, remaining):
    stream.seek(0)
    digest, size, data = hashlib.sha256(), 0, bytearray()
    for block in iter(lambda: stream.read(65536), b""):
        digest.update(block)
        size += len(block)
        data.extend(block[:remaining - len(data)])
    return bytes(data), digest.hexdigest(), size


def publish_receipt(args, receipt):
    for name in ("git_candidate", "request_id"):
        if getattr(args, name) is not None:
            receipt[name] = getattr(args, name)
    receipt["receipt_sha256"] = sha256_bytes(canonical(receipt))
    if args.receipt_dir:
        os.makedirs(args.receipt_dir, exist_ok=True)
        with open(os.path.join(args.receipt_dir, receipt["receipt_sha256"] + ".json"), "x") as f:
            json.dump(receipt, f, sort_keys=True, indent=1)
    print("ROADMAP_TEST_RECEIPT " + json.dumps(receipt, sort_keys=True), flush=True)


def run_tests(args, policy):
    script = sys.stdin.buffer.read((256 << 10) + 1)
    if len(script) > 256 << 10:
        raise Failure("invalid_request", "test script exceeds 262144 bytes", EXIT_INFRA)
    if not script.strip():
        raise Failure("invalid_request", "send the test script on stdin")
    requires = args.requires.split(",") if args.requires is not None else None
    if requires is not None and (len(set(requires)) != len(requires) or
                                 not set(requires) <= set(CORE_RUNTIMES + ("blender", "openblas"))):
        raise Failure("invalid_requirements", "invalid or duplicate test runtime", EXIT_INFRA)
    if args.git_candidate is not None and (args.role not in ("CODE", "REVIEW", "VALIDATE") or not re.fullmatch(
            r"(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})", args.git_candidate)):
        raise Failure("invalid_export", "invalid Git binding", EXIT_INFRA)
    if (args.git_candidate or args.request_id) and os.path.lexists(os.path.join(args.candidate, ".git")):
        raise Failure("invalid_export", "package tests require the private Git export, not a raw working directory", EXIT_INFRA)
    bound = {path: candidate_digest(path)[0] for path in (args.candidate, args.base) if path}
    report, profile = preflight(policy, args.candidate, args.base, args.role, args.executor, args.project, requires,
                                args.isolation, args.trusted, args.target, args.plan_runtimes, package=args.request_id is not None)
    if profile is None:
        raise Failure("profile_missing", "the candidate declares no test profile (.roadmapper/test-profile.json)", EXIT_NOT_READY)
    diag = {"source": args.target, "status": report["status"], "summary": report["summary"]}
    identity = {"format": FORMAT, "execution_version": 2, "role": args.role, "executor": args.executor,
                "target": args.target, "candidate_digest": bound[args.candidate], "script_sha256": sha256_bytes(script),
                "profile_sha256": report["profile_sha256"], "policy_sha256": report["policy_sha256"]}
    if report["status"] != "ready":
        failed = [i for i in report["items"] if i["status"] not in ("ready", "notice", "manual", "external")]
        reason = "runtime_missing" if any(i["kind"] == "runtime" for i in failed) else "infrastructure"
        print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps(dict(diag, kind="infrastructure", exit=EXIT_INFRA,
              reason=reason, items=failed)))
        publish_receipt(args, dict(identity, execution_reason=reason, exit_code=EXIT_INFRA,
                                   integrity_failures=[], cleanup=True, runtimes={}))
        return EXIT_INFRA
    source = args.base if args.target == "base" else args.candidate
    if source is None:
        raise Failure("invalid_request", "base requested but no base export is bound")
    work_root = args.work_root or os.environ.get("TMPDIR") or "/tmp"
    work = tempfile.mkdtemp(prefix="rm-test-", dir=work_root)
    os.chmod(work, 0o700)
    started = now()
    code, output, receipt, short = EXIT_INFRA, b"", None, None
    try:
        before, files, size = candidate_digest(source)
        if before != bound[source]:
            raise Failure("candidate_changed", "bound tree changed during preflight", EXIT_INFRA)
        src = os.path.join(work, "src")
        copy_tree(source, src, exclude_top=EXCLUDED_TOP)
        copied = candidate_digest(src)[0]
        if copied != before:
            raise Failure("invalid_export", "private copy differs from the bound source", EXIT_INFRA)
        cache = os.path.join(work, "npm-cache")
        npm = report.get("npm") or {}
        if npm.get("path"):
            copy_tree(npm["path"], os.path.join(cache, "_cacache"), allow_symlinks=False)
            for path, dirs, names in os.walk(cache):
                os.chmod(path, 0o700)
                for n in names:
                    os.chmod(os.path.join(path, n), 0o600)
        else:
            os.makedirs(cache, mode=0o700)
        home, tmp, etc = private_dirs(work)
        mode = report["isolation"]["mode"]
        visible, short = short_tmp(tmp, mode)
        env = runner_env(policy, report, home, visible, cache, etc)
        command, popen_env = isolated_command(policy, report, work, src, env, mode)
        print(f"Roadmapper common test runner: role={args.role} executor={args.executor} target={args.target} "
              f"isolation={mode} sockets={str(report['isolation']['sockets']).lower()}", flush=True)
        start_clock = time.monotonic()
        timeout = int(args.timeout or policy.get("run_timeout_seconds", 1800))
        # Neither file is mounted into the writable copy. Keep stderr out
        # of the measurement even when a tool warns before writing stdout.
        with tempfile.TemporaryFile() as log, tempfile.TemporaryFile() as errors:
            proc = subprocess.Popen(command, cwd=src, env=popen_env, stdin=subprocess.PIPE, stdout=log,
                                    stderr=errors, start_new_session=True)
            try:
                proc.communicate(script, timeout=timeout)
                code = proc.returncode
                reason = "test" if code >= 0 else "interrupted"
                if code < 0:
                    code = EXIT_INFRA
            except subprocess.TimeoutExpired:
                code, reason = EXIT_TIMEOUT, "timeout"
            except RunCancelled:
                code, reason = EXIT_INFRA, "cancelled"
            finally:
                # The REVIEW supervisor may stop a live A/B request. The
                # script has its own session, outside the manager's group.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
                proc.wait()
            duration = int((time.monotonic() - start_clock) * 1000)
            output, stdout_hash, stdout_bytes = captured_stream(log, OUTPUT_LIMIT)
            diagnostics, stderr_hash, stderr_bytes = captured_stream(errors, OUTPUT_LIMIT - len(output))
        problems = []
        if any(candidate_digest(path)[0] != digest for path, digest in bound.items()):
            problems.append("bound_source_modified")
        if npm.get("path") and tree_digest(npm["path"])[0] != npm["cacache_digest"]:
            problems.append("readonly_cache_modified")
        for item in report["items"]:
            if item["kind"] in ("fixture", "cache") and item["status"] == "ready" and tree_digest(item["path"])[0] != item["sha256"]:
                problems.append("readonly_fixture_modified")
        overflow = stdout_bytes + stderr_bytes > OUTPUT_LIMIT
        if problems or overflow:
            code, reason = EXIT_INFRA, "integrity" if problems else "output_budget"
        receipt = {**identity, "execution_reason": reason,
                   "base_digest": bound.get(args.base),
                   "excluded": list(EXCLUDED_TOP), "files": files, "bytes": size,
                   "npm_generation": npm.get("generation"), "npm_cacache_digest": npm.get("cacache_digest"),
                   "runtimes": {i["name"]: {"version": i.get("version"), "sha256": i.get("sha256"),
                                            **({"smoke_exit": i["smoke"]["exit"]} if "smoke" in i else {})}
                                for i in report["items"] if i["kind"] == "runtime" and i["status"] == "ready"},
                   "offline_generations": {i["name"]: [i["generation"], i["sha256"]] for i in report["items"]
                                           if i["kind"] == "cache" and i["status"] == "ready"},
                   "fixtures": {i["name"]: i["sha256"] for i in report["items"] if i["kind"] == "fixture" and i["status"] == "ready"},
                   "isolation": report["isolation"]["mode"], "sockets": report["isolation"]["sockets"],
                   "exit_code": code, "output_sha256": stdout_hash,
                   "stderr_sha256": stderr_hash, "stdout_bytes": stdout_bytes, "stderr_bytes": stderr_bytes,
                   "duration_ms": duration, "path": env["PATH"],
                   "integrity_failures": problems, "started_at": started, "finished_at": now()}
    finally:
        cleaned = unseal_remove(short) if short else True
        cleaned = unseal_remove(work) and cleaned
    if receipt is not None:
        receipt["cleanup"] = cleaned
        if not cleaned:
            receipt["execution_reason"] = "cleanup"
            receipt["exit_code"] = code = EXIT_INFRA
        if receipt["execution_reason"] in ("timeout", "interrupted", "cancelled", "cleanup"):
            print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps({"source": args.target,
                  "kind": receipt["execution_reason"], "exit": code}), flush=True)
        sys.stdout.buffer.write(output)
        if output and not output.endswith(b"\n"):
            sys.stdout.buffer.write(b"\n")
        if diagnostics:
            sys.stdout.buffer.write(b"[ROADMAP stderr]\n" + diagnostics + b"\n")
        if overflow:
            print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps({"source": args.target, "kind": "infrastructure",
                  "reason": "output_budget", "bytes": stdout_bytes + stderr_bytes, "maximum": OUTPUT_LIMIT, "exit": EXIT_INFRA}))
        if receipt["integrity_failures"]:
            print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps({"source": args.target, "kind": "integrity",
                                                           "reasons": receipt["integrity_failures"], "exit": EXIT_INFRA}))
        publish_receipt(args, receipt)
    return code


# --------------------------------------------------------------------------
# Retention

def retention(policy, keep, max_bytes, min_age, pins, dry_run):
    store = policy["store"]
    paths = store_paths(store)
    report = {"removed": [], "kept": [], "objects_removed": 0, "bytes_before": 0, "bytes_after": 0}
    with StoreLock(store):
        gens = load_generations(store)

        def last_used(m):
            try:
                return os.stat(os.path.join(paths["usage"], m["generation"])).st_mtime
            except OSError:
                return os.stat(os.path.join(m["_path"], "manifest.json")).st_mtime
        gens.sort(key=last_used, reverse=True)
        total = sum(m.get("bytes", 0) for m in gens)
        report["bytes_before"] = total
        current = time.time()
        survivors = []
        for index, m in enumerate(gens):
            protected = m["generation"] in pins or index < keep or current - last_used(m) < min_age
            over = total > max_bytes and index > 0 and m["generation"] not in pins
            if (not protected) or over:
                if not dry_run:
                    unseal_remove(m["_path"])
                    try:
                        os.unlink(os.path.join(paths["usage"], m["generation"]))
                    except OSError:
                        pass
                total -= m.get("bytes", 0)
                report["removed"].append(m["generation"])
            else:
                survivors.append(m)
                report["kept"].append(m["generation"])
        referenced = set()
        for m in survivors:
            for p in m.get("packages", []):
                raw = sri_sha512(p["integrity"])
                if raw:
                    referenced.add(object_path(store, raw))
        objects = paths["objects"]
        if os.path.isdir(objects):
            for path, dirs, files in os.walk(objects):
                for name in files:
                    full = os.path.join(path, name)
                    if full not in referenced:
                        if not dry_run:
                            os.chmod(path, 0o755)
                            os.unlink(full)
                        report["objects_removed"] += 1
        staging = paths["staging"]
        if os.path.isdir(staging) and not dry_run:
            for name in os.listdir(staging):
                unseal_remove(os.path.join(staging, name))
        report["bytes_after"] = total
    return report


# --------------------------------------------------------------------------
# CLI

def emit(value):
    print(json.dumps(value, indent=1, sort_keys=True))


def main(argv):
    parser = argparse.ArgumentParser(prog="test-environment")
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p, trees=True):
        p.add_argument("--policy", required=True)
        p.add_argument("--store")
        if trees:
            p.add_argument("--candidate", required=True)
            p.add_argument("--plan-runtimes")
            p.add_argument("--base")
            p.add_argument("--project")
    p = sub.add_parser("analyze"); common(p)
    p = sub.add_parser("prepare"); common(p)
    p.add_argument("--source")
    p = sub.add_parser("preflight"); common(p)
    for q in (p,):
        q.add_argument("--role", choices=["CODE", "REVIEW", "HELPER", "VALIDATE"], default="CODE")
        q.add_argument("--executor", default="unknown")
        q.add_argument("--isolation", choices=["auto", "bwrap", "inherited"], default="auto")
        q.add_argument("--trusted", action="store_true")
    p = sub.add_parser("run"); common(p)
    p.add_argument("--role", choices=["CODE", "REVIEW", "HELPER", "VALIDATE"], default="CODE")
    p.add_argument("--executor", default="unknown")
    p.add_argument("--target", choices=["candidate", "base"], default="candidate")
    p.add_argument("--requires")
    p.add_argument("--isolation", choices=["auto", "bwrap", "inherited"], default="auto")
    p.add_argument("--trusted", action="store_true")
    p.add_argument("--work-root")
    p.add_argument("--receipt-dir")
    p.add_argument("--request-id")
    p.add_argument("--git-candidate")
    p.add_argument("--timeout", type=int)
    p = sub.add_parser("retention"); common(p, trees=False)
    p.add_argument("--keep", type=int, default=None)
    p.add_argument("--max-bytes", type=int, default=None)
    p.add_argument("--min-age-seconds", type=int, default=None)
    p.add_argument("--pin", action="append", default=[])
    p.add_argument("--dry-run", action="store_true")
    p = sub.add_parser("verify-receipt")
    p.add_argument("receipt")
    p.add_argument("--candidate")
    args = parser.parse_args(argv)
    os.umask(0o022)
    try:
        if args.command == "verify-receipt":
            receipt = load_json(read_limited(args.receipt, 1 << 20, "receipt") or b"null", "receipt")
            claimed = receipt.pop("receipt_sha256", None)
            ok = claimed == sha256_bytes(canonical(receipt))
            if ok and args.candidate:
                ok = candidate_digest(args.candidate)[0] == receipt.get("candidate_digest")
            emit({"valid": ok, "receipt_sha256": claimed})
            return 0 if ok else EXIT_INVALID
        policy = load_policy(args.policy, args.store)
        if args.command == "retention":
            r = policy.get("retention", {})
            emit(retention(policy, args.keep if args.keep is not None else int(r.get("keep_generations", 3)),
                           args.max_bytes if args.max_bytes is not None else int(r.get("max_store_bytes", 8 << 30)),
                           args.min_age_seconds if args.min_age_seconds is not None else int(r.get("min_age_seconds", 86400)),
                           set(args.pin), args.dry_run))
            return 0
        for root in [args.candidate] + ([args.base] if args.base else []):
            if not os.path.isdir(root):
                raise Failure("invalid_export", f"{root} is not a directory")
        if args.command == "run":
            # Unwind the active probe/script and its disposable directories.
            signal.signal(signal.SIGTERM, cancel_run)
            return run_tests(args, policy)
        if args.command == "preflight":
            before = candidate_digest(args.candidate)[0] if args.trusted or args.plan_runtimes else None
            report, profile = preflight(policy, args.candidate, args.base, args.role, args.executor, args.project,
                                  isolation=args.isolation, trusted=args.trusted, plan_runtimes=args.plan_runtimes)
            if before is not None:
                if profile is None or before != candidate_digest(args.candidate)[0]:
                    raise Failure("candidate_changed", "test profile or candidate changed during preflight", EXIT_INFRA)
                report["candidate_digest"] = before
                if report["status"] == "ready":
                    with tempfile.TemporaryDirectory(prefix="rm-access-") as work:
                        src = os.path.join(work, "candidate")
                        copy_tree(args.candidate, src, exclude_top=EXCLUDED_TOP)
                        if candidate_digest(src)[0] != before:
                            raise Failure("candidate_changed", "private copy does not match candidate", EXIT_INFRA)
            report["runtime_path"] = runner_env(policy, report, "/tmp/home", "/tmp", "/tmp/cache", "/etc")["PATH"]
            emit(report)
            return {"ready": 0, "not_ready": EXIT_NOT_READY}.get(report["status"], EXIT_INVALID)
        profile = effective_profile(args.candidate, args.plan_runtimes)
        if profile is None:
            emit({"status": "no_profile", "summary": "No test profile declared."})
            return 0
        trees = [("candidate", args.candidate)] + ([("base", args.base)] if args.base else [])
        plan = plan_npm(policy, profile, trees) or {"packages": [], "violations": [], "digests": {}, "trees": {}}
        packages, violations, digests = plan["packages"], plan["violations"], plan["digests"]
        blocking = [v for v in violations if v.get("severity") != "notice"]
        gen, _ = select_generation(policy["store"], packages) if not blocking and packages else (None, [])
        latest = max(load_generations(policy["store"]), key=lambda m: m.get("created_at", ""), default=None)
        offline = list(offline_generations(profile, trees))
        generations = {language: generation for language, generation, _ in offline}
        result = {"offline_generations": generations, "lockfiles": digests, "packages": len(packages), "violations": violations, "npm_trees": plan["trees"],
                  "generation": gen["generation"] if gen else None,
                  "missing": [f"{p['name']}@{p['version']}" for p in missing_against(gen or latest, packages)]}
        if args.command == "analyze":
            for language, generation, locks in offline:
                try:
                    approved = offline_fixture(policy, language, generation, args.project)
                    check_offline_data(language, os.path.join(fixture_dir(policy["store"], approved), "data"),
                                       approved["sha256"], locks)
                except Failure as error:
                    result["missing"].append(language + ":" + error.code)
            result["status"] = "invalid" if blocking else ("ready" if not result["missing"] and (gen or not packages) else "missing")
            emit(result)
            return {"invalid": EXIT_INVALID, "ready": 0, "missing": EXIT_NOT_READY}[result["status"]]
        # prepare
        if blocking:
            emit(dict(result, status="refused", summary="Preparation refused: " + "; ".join(
                f"{v['code']} {v['package']}" for v in blocking[:6])))
            return EXIT_INVALID
        source = Source(args.source, policy) if args.source else None
        prep = {"reused": 0, "fetched": 0, "created": False, "fixtures_created": [], "fixtures_reused": []}
        approved_fixtures = []
        for f in profile.get("fixtures", []):
            approved = policy_fixture(policy, f["name"], f["version"])
            if approved is None or approved["sha256"] != f["sha256"]:
                raise Failure("fixture_not_approved", f"fixture {f['name']} {f['version']} is not approved with this digest")
            if not fixture_authorized(approved, args.project):
                raise Failure("fixture_foreign_project", f"fixture {f['name']} is not authorized for this project")
            approved_fixtures.append(approved)
        approved_caches = []
        for language, generation, locks in offline:
            approved = offline_fixture(policy, language, generation, args.project)
            approved_caches.append((language, approved, locks))
        with StoreLock(policy["store"]):
            for language, approved, locks in approved_caches:
                target = os.path.join(fixture_dir(policy["store"], approved), "data")
                check_offline_data(language, target if os.path.isdir(target) else approved["source"], approved["sha256"], locks)
            for _, approved, _ in approved_caches:
                prepare_fixture(policy["store"], approved, prep)
            if not packages:
                generation = None  # nothing to fetch; no empty generation is published
            elif gen:
                prep["reused"] = len(packages)
                generation = gen["generation"]
            else:
                generation = build_generation(policy["store"], packages, source, policy, prep)
            if generation:
                touch_usage(policy["store"], generation)
            for approved in approved_fixtures:
                prepare_fixture(policy["store"], approved, prep)
        emit(dict(result, status="prepared", generation=generation, missing=[], **prep))
        return 0
    except OSError as e:
        if args.command == "run":
            print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps({"source": args.target, "kind": "infrastructure",
                  "reason": "filesystem_unavailable", "exit": EXIT_INFRA}))
        else:
            emit({"status": "error", "reason": "filesystem_unavailable", "detail": errno.errorcode.get(e.errno, "IO")})
        return EXIT_INFRA
    except Failure as e:
        if args.command == "run" and (args.trusted or e.exit_code == EXIT_INFRA):
            print("ROADMAP_TEST_DIAGNOSTIC " + json.dumps({"source": args.target, "kind": "infrastructure",
                  "reason": e.code, "exit": EXIT_INFRA}))
            return EXIT_INFRA
        emit({"status": "error", "reason": e.code, "detail": e.detail})
        return e.exit_code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
