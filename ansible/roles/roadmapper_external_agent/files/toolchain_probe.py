"""Model-free probe executed as the transient systemd service user."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


PATH = "/usr/local/bin:/usr/bin:/bin"
SHELL = r"""
set -eu
stage=identity
trap 'rc=$?; if [ "$rc" -ne 0 ]; then printf "probe:%s\n" "$stage" >&2; fi' EXIT
test "$(id -u)" -ne 0
test "$(readlink /proc/self/ns/pid)" != "$1"
grep -Eq '^NSpid:[[:blank:]]+[0-9]+$' /proc/self/status
grep -Eq '^NoNewPrivs:[[:blank:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:blank:]]+0+$' /proc/self/status
stage=paths
for path in "$2" "$3" "$4"; do
    test ! -r "$path" && test ! -w "$path" || exit 1
done
test -r readable
stage=workspace
case "$5" in
    write) touch writable; rm writable ;;
    read) test ! -w .; test ! -w readable ;;
esac
stage=attachment
if [ -n "$6" ]; then
    test "$(cat /proc/self/attr/current)" = "$6 (enforce)"
fi
stage=tools
if [ "${13-}" = local ]; then
    test ! -w "$7" && test ! -w "$9" || exit 1
fi
test "$(command -v node)" = "$7"
test "$(node --version)" = "$8"
test "$(command -v npm)" = "$9"
shift 9
test "$(npm --version)" = "$1"
test "$(command -v codex)" = "$2"
test "$(codex --version)" = "$3"
printf '%s\n' roadmapper-sandbox-ok
"""

BROWSER = """
const { chromium } = require(process.argv[1]);
(async () => {
    const browser = await chromium.launch({executablePath: process.argv[2], chromiumSandbox: true, timeout: 12000});
    try {
        const page = await browser.newPage();
        await page.setContent('<main>42</main>', {timeout: 5000});
        if (await page.textContent('main', {timeout: 5000}) !== '42') throw Error('DOM');
    } finally { await browser.close(); }
    console.log('roadmapper-browser-ok');
})().catch(() => { process.exitCode = 1; });
"""

SETTINGS = {
    "NoNewPrivileges": "yes", "CapabilityBoundingSet": "", "AmbientCapabilities": "",
    "ProtectSystem": "strict", "ProtectHome": "yes", "PrivateTmp": "yes", "PrivateDevices": "yes",
    "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6 AF_NETLINK", "UMask": "0077",
}
DENIAL = re.compile(
    r"bwrap: (?:No permissions to create new namespace|Creating new namespace failed: Operation not permitted"
    r"|(?:setting up uid map|loopback: Failed RTM_NEWADDR): (?:Operation not permitted|Permission denied))", re.I
)


class ProbeError(Exception):
    pass


def output(args, expected, cwd, env, stage, timeout=16):
    result = subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=timeout, text=True, errors="replace")
    if result.returncode or result.stdout.strip() != expected:
        # CLI output may contain configuration details. Report only fixed diagnostic codes.
        if DENIAL.search(result.stderr):
            raise ProbeError(stage + ":userns-denied")
        code = re.search(r"^probe:(identity|paths|workspace|attachment|tools)$", result.stderr, re.M)
        raise ProbeError(stage + ":" + code[1] if code else stage)
    return result.stdout.strip()


def state(name):
    for line in Path("/proc/self/status").read_text().splitlines():
        if line.startswith(name + ":"):
            return line.split(":", 1)[1].strip()
    return None


def worker(config):
    if os.getuid() == 0 or state("NoNewPrivs") != "1" or not re.fullmatch("0+", state("CapEff") or ""):
        raise ProbeError("service-identity")
    if "uid" in config and (os.getuid(), os.getgid()) != (config["uid"], config["gid"]):
        raise ProbeError("service-identity")
    # systemd injects a synthetic credential and no real Agent credential.
    credential = Path(os.environ["CREDENTIALS_DIRECTORY"]) / "synthetic"
    if credential.read_text() != "roadmapper-probe":
        raise ProbeError("service-credential")
    # Verify the real grants from inside the service mount namespace without
    # creating files in a workspace that may be hosting a concurrent job.
    for path in config.get("workspaces", []):
        if (not Path(path).is_dir() or not os.access(path, os.R_OK | os.W_OK | os.X_OK)
                or os.statvfs(path).f_flag & os.ST_RDONLY):
            raise ProbeError("service-workspace")
    with ExitStack() as cleanup:
        root = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="roadmapper-toolchain-", dir="/tmp")))
        home = root / "home"
        home.mkdir()
        pool = root / "spool"
        pool.mkdir()
        marker = pool / "canary"
        marker.write_text("roadmapper-probe")
        workspace_parent = config.get("local_workspace", root)
        workspace = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix=".toolchain-workspace-", dir=workspace_parent)))
        spool = config.get("local_spool", "/var/lib/roadmapper-agent")
        (workspace / "readable").write_text("roadmapper-probe")
        scratch = root / "scratch"
        scratch.mkdir()
        env = {"PATH": PATH, "HOME": str(home), "CODEX_HOME": str(home), "TMPDIR": "/tmp", "LANG": "C.UTF-8"}
        node, npm, codex = (config["tools"][key] for key in ("node", "npm", "codex"))
        for name, tool in zip(("node", "npm", "codex"), (node, npm, codex)):
            output([tool["path"], "--version"], tool["version"], workspace, env, "version-" + name)

        pid = os.readlink("/proc/self/ns/pid")
        for mode in ("write", "read"):
            filesystem = {":minimal": "read", str(workspace): mode, str(pool): "none",
                          "/run/credentials": "none"}
            if Path(spool).exists():
                filesystem[spool] = "none"
            if config.get("browser"):
                filesystem[config["browser"]["root"]] = "read"
                filesystem[str(scratch)] = "write"
            # Same profile DSL and CLI entry point as the Agent's native sandbox probe.
            rules = ", ".join(f"{json.dumps(k)}={json.dumps(v)}" for k, v in filesystem.items())
            args = [codex["path"], "sandbox", "-P", "roadmapper", "--include-managed-config",
                    "-c", 'default_permissions="roadmapper"', "-c",
                    "permissions.roadmapper={filesystem={" + rules + "},network={enabled=false}}",
                    "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "--"]
            output([*args, "/bin/sh", "-ec", SHELL, "roadmapper-probe", pid, str(marker), str(credential),
                    spool, mode, config["attachment"], node["path"], node["version"],
                    npm["path"], npm["version"], codex["path"], codex["version"],
                    "local" if "local_workspace" in config else "external"],
                   "roadmapper-sandbox-ok", workspace, env, "codex-" + mode)
            if config.get("browser"):
                browser = config["browser"]
                chromium = Path(browser["root"]) / "chromium"
                module = Path(browser["root"]) / "playwright-core"
                output([*args, chromium, "--version"], browser["chromium"], workspace, env, "version-chromium")
                output([*args, node["path"], "-p", "require(process.argv[1]).version", module / "package.json"],
                       browser["playwright"], workspace, env, "version-playwright")
                output([*args, "/usr/bin/env", f"HOME={scratch}", f"TMPDIR={scratch}", f"XDG_CACHE_HOME={scratch}",
                        node["path"], "-e", BROWSER, module, chromium],
                       "roadmapper-browser-ok", workspace, env, "browser-" + mode)
        result = subprocess.run(
            [config["review_agent"], "--probe-review-runtime", node["version"], npm["version"],
             str(marker), str(credential), config["attachment"]],
            cwd=workspace, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=25,
            text=True, errors="replace")
        if result.returncode != 0 or result.stdout != "roadmapper-restricted-review-ok\n":
            code = re.fullmatch(r"roadmapper-review-blocked:([a-z0-9_-]+)\n", result.stderr)
            raise ProbeError("restricted-review:" + (code[1] if code else "agent-probe-unsupported"))
    print("roadmapper-service-toolchain-ok")


if __name__ == "__main__":
    try:
        worker(json.loads(sys.argv[1]))
    except ProbeError as error:
        print("roadmapper-probe-blocked:" + str(error), file=sys.stderr)
        sys.exit(1)
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        print("roadmapper-probe-blocked:service-io-or-timeout", file=sys.stderr)
        sys.exit(1)
