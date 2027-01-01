#!/usr/bin/env python3
"""Verify this file against an independent SHA-256 before running it with python3 -I."""
import argparse
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from urllib.parse import urlsplit

TAG = None
ASSETS = {}
REPOSITORY = "olllowitsch/roadmapper-public"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class HTTPS(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        require(urlsplit(newurl).scheme == "https", "Download verweigert, Weiterleitung ohne HTTPS.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch(url, dest, expected):
    require(urlsplit(url).scheme == "https", "Download nur über HTTPS.")
    if not os.path.lexists(dest):
        try:
            with urllib.request.build_opener(HTTPS()).open(url, timeout=60) as response:
                remote = parsedate_to_datetime(response.headers["Date"])
                require(abs((datetime.now(timezone.utc) - remote).total_seconds()) < 600,
                        "Systemzeit weicht vom Downloadserver ab. UTC und NTP prüfen.")
                with tempfile.NamedTemporaryFile(dir=dest.parent) as tmp:
                    shutil.copyfileobj(response, tmp)
                    tmp.flush()
                    require(digest(Path(tmp.name)) == expected, "Download SHA-256 falsch. Release prüfen.")
                    os.link(tmp.name, dest)
        except OSError as error:
            raise ValueError(f"Download fehlgeschlagen. Repository, Tag, Netz, Speicher, TLS und Uhrzeit prüfen ({error}).") from error
    require(stat.S_ISREG(dest.lstat().st_mode) and digest(dest) == expected,
            f"SHA-256 oder Dateityp falsch. Lokalen Download prüfen: {dest}")


def unpack(path, directory):
    root = directory / path.name.removesuffix(".tar.gz")
    with tarfile.open(path, "r:gz") as archive:
        seen = set()
        for item in archive.getmembers():
            parts = item.name.split("/")
            require(parts[0] == root.name and all(p not in ("", ".", "..") for p in parts)
                    and item.name not in seen and (item.isdir() or item.isreg()),
                    f"Unsicherer Archivpfad oder Typ: {item.name}")
            seen.add(item.name)
        archive.extractall(directory, filter="data")
    sums = {}
    for line in (root / "SHA256SUMS").read_text().splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  \./(.+)", line)
        require(match and match[2] not in sums, "Fehlerhafte innere Prüfsummenliste.")
        sums[match[2]] = match[1]
    actual = {str(p.relative_to(root)): digest(p) for p in root.rglob("*")
              if p.is_file() and p != root / "SHA256SUMS"}
    require(actual == sums and actual, "Innere SHA-256-Prüfung fehlgeschlagen.")
    binding = json.loads((root / "SOURCE-BINDING.json").read_bytes())
    require(isinstance(binding, dict) and set(binding) == {
                "repository", "tag", "version", "schema", "source_archive_sha256", "source_manifest_sha256"}
            and binding["repository"] == REPOSITORY and binding["tag"] == TAG == "v4.0.0"
            and binding["version"] == TAG[1:] and binding["schema"] == 76
            and all(re.fullmatch("[a-f0-9]{64}", binding[field])
                    for field in ("source_archive_sha256", "source_manifest_sha256")),
            "Herkunft, Version oder Schema des Pakets weicht ab.")
    payload = root / "payload.tar.gz"
    if payload.exists():
        with tarfile.open(payload, "r:gz") as inner:
            names = set()
            for item in inner:
                name = Path(item.name)
                require(not name.is_absolute() and ".." not in name.parts and name not in names
                        and (item.isdir() or item.isreg()), "Unsicherer Payload-Eintrag.")
                names.add(name)
    return root


def platform_check():
    info = platform.freedesktop_os_release()
    require(platform.system() == "Linux" and platform.machine() == "x86_64"
            and info["ID"] == "ubuntu" and (info["VERSION_ID"], sys.version_info[:2]) == ("26.04", (3, 14)),
            "Roadmapper v4.0.0 erfordert Ubuntu 26.04 amd64 mit System-Python 3.14 und python3-venv.")
    require(datetime.now(timezone.utc).year >= 2026, "Systemzeit falsch. UTC und NTP prüfen.")
    if Path("/run/systemd/system").is_dir():
        result = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"],
                                capture_output=True, text=True)
        require(result.stdout.strip() == "yes", "Systemzeit nicht synchronisiert. NTP prüfen.")
    require(shutil.which("apt-get") and shutil.which("dpkg"), "APT und dpkg werden benötigt.")
    audit = subprocess.run(["dpkg", "--audit"], capture_output=True, text=True)
    require(not audit.returncode and not audit.stdout.strip(), "APT/dpkg unvollständig. dpkg --audit prüfen.")


    plan = subprocess.run(["apt-get", "--simulate", "-o", "Dir::Cache::pkgcache=",
                           "-o", "Dir::Cache::srcpkgcache=", "check"], capture_output=True)
    require(not plan.returncode, "APT-Abhängigkeiten fehlerhaft. apt-get check und Paketindizes prüfen.")


def bootstrap(root, venv):
    try:
        subprocess.run([sys.executable, "-I", "-m", "venv", venv], check=True)
        subprocess.run([venv / "bin/python", "-I", "-m", "pip", "--isolated", "--disable-pip-version-check",
                        "--no-cache-dir", "install", "--no-index", "--only-binary=:all:",
                        "--find-links", root / "wheels", "-r", root / "ansible/requirements.txt"],
                       env=dict(os.environ, PIP_CONFIG_FILE="/dev/null"), check=True)
        subprocess.run([venv / "bin/ansible-playbook", "--version"], check=True)
    except subprocess.CalledProcessError as error:
        raise ValueError("Offline-Bootstrap fehlgeschlagen. python3-venv und Wheels für System-Python prüfen.") from error


def deploy(args, root, venv):
    if args.action == "setup":
        cmd = ["bash", root / "ansible/install-local.sh", venv, args.operator]
        check, apply = [*cmd, "--check"], cmd
    elif args.action == "agent":
        archive = root / f"roadmapper-external-agent-{TAG[1:]}-linux-amd64.tar.gz"
        require(archive.is_file(), "Agent-Archiv passt nicht zum Release-Tag.")
        config = dict(args.agent, agent_archive=str(archive), agent_version=TAG[1:], agent_sha256=digest(archive))
        apply = [venv / "bin/ansible-playbook", "-i", root / "ansible/inventory.yml",
                 root / "ansible/agent.yml", "-e", json.dumps(config)]
        check = [*apply, "--check"]
    else:
        return
    subprocess.run(check, check=True, cwd=root)
    if args.apply:
        subprocess.run(apply, check=True, cwd=root)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--repo", required=True, choices=[REPOSITORY])
    parser.add_argument("--tag", required=True, choices=[TAG])
    parser.add_argument("action", choices=["bootstrap", "setup", "agent", "recovery"])
    parser.add_argument("--operator", type=Path)
    parser.add_argument("--agent", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    require((args.action == "setup") == bool(args.operator) and (args.action == "agent") == bool(args.agent)
            and (not args.apply or args.action in ("setup", "agent")),
            "Setup benötigt --operator, Agent benötigt --agent. Nur beide erlauben --apply.")
    if args.operator or args.agent:
        require((args.operator or args.agent).is_absolute(), "Absoluten Konfigurationspfad angeben.")
    if args.agent:
        config = json.loads(args.agent.read_text())
        require(isinstance(config, dict) and set(config) <= {"agent_action", "agent_id", "agent_credential_file",
                "agent_ca_file", "agent_workspaces", "agent_maintenance_confirmed", "agent_toolchain_lock"},
                "Unzulässige Agent-Optionen.")
        require(config.get("agent_action") in ("install", "resume", "toolchain"), "Unzulässige Agent-Aktion.")
        require(config["agent_action"] != "toolchain" or config.get("agent_toolchain_lock"),
                "Für die Toolchain-Wartung ist ein Lock erforderlich.")
        args.agent = config
    os.umask(0o077)
    platform_check()
    cache = Path.home() / ".roadmapper-releases"
    cache.mkdir(exist_ok=True)
    require(cache.resolve() == cache and cache.stat().st_uid == os.geteuid()
            and not cache.stat().st_mode & 0o077, "Privates Downloadverzeichnis mit Modus 0700 erforderlich.")
    kind = {"bootstrap": "install", "setup": "install"}.get(args.action, args.action)
    name, expected = ASSETS[kind]
    path = cache / name
    fetch(f"https://github.com/{args.repo}/releases/download/{TAG}/{name}", path, expected)
    directory = Path(tempfile.mkdtemp(dir=cache))
    try:
        root = unpack(path, directory)
        venv = directory / "venv"
        os.environ.update(ANSIBLE_CONFIG=str(root / "ansible/ansible.cfg"), PYTHONDONTWRITEBYTECODE="1")
        bootstrap(root, venv)
        if args.action in ("bootstrap", "recovery"):
            print(f"Geprüft und frisch entpackt in {root}\nAnsible: {venv}")
            return
        deploy(args, root, venv)
    finally:
        if args.action not in ("bootstrap", "recovery"):
            shutil.rmtree(directory)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError:
        sys.exit("Lokale Prüfung/Ausführung fehlgeschlagen. Bei APT-Sperren abwarten, bei 404 Indizes und Uhrzeit prüfen.")
    except (ValueError, KeyError, TypeError, OSError, tarfile.TarError, StopIteration) as error:
        sys.exit(f"Roadmapper: {error}")
