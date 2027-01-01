"""Host-side operations that need a read-only probe or an atomic publication."""
import fnmatch
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import uuid

CONFIG = Path("/etc/roadmapper")
STATE = Path("/var/lib/roadmapper")
AGENT = Path("/var/lib/roadmapper-agent")
DEFAULT_AGENT = "roadmapper-agent"
ISOLATED_AGENT = "roadmapper-local-agent"
PREFIX = Path("/opt/roadmapper")
UNITS = Path("/etc/systemd/system")
NGINX = Path("/usr/sbin/nginx")
NGINX_SITE = Path("/etc/nginx/sites-enabled/roadmapper-install.conf")
# ProtectHome=yes, PrivateTmp=yes and PrivateDevices=yes in the proxy unit.
PROXY_HIDDEN = tuple(map(Path, ("/root", "/home", "/run/user", "/tmp", "/var/tmp", "/dev")))
ROOT_UID = 0


def require(ok, message):
    if not ok:
        raise ValueError(message)


def call(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=120, **kwargs).stdout.strip()


def exists(path):
    return path.exists() or path.is_symlink()


def atomic(path, content, mode=0o600, *, exclusive=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            os.fchmod(f.fileno(), mode)
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
            if exclusive:
                info = os.fstat(f.fileno())
                os.link(temp, path)
                return info.st_dev, info.st_ino
            else:
                os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def normalized_path(value):
    require(isinstance(value, str) and re.fullmatch(r"/[A-Za-z0-9_./+-]+", value)
            and ".." not in Path(value).parts, "Expected an absolute path without spaces or '..'.")
    return value


def private_proxy_tls_path(value, field):
    # Check every symlink hop as well as the final path. Keep the configured
    # name in Nginx so managed renewal links continue to work.
    path = Path("/")
    pending = list(Path(value).parts[1:])
    links = 0
    require(pending, f"Expected a TLS file for {field}: {value}")
    while pending:
        part = pending.pop(0)
        if part == "..":
            path = path.parent
            continue
        entry = path / part
        require(not any(entry.is_relative_to(hidden) for hidden in (*PROXY_HIDDEN, Path("/proc"), Path("/sys"))),
                f"TLS {field} is outside the private Nginx unit's accessible filesystem: {value} (via {entry})")
        info = entry.lstat()
        require(info.st_uid == ROOT_UID, f"TLS {field} must use root-owned paths: {entry}")
        if stat.S_ISLNK(info.st_mode):
            links += 1
            require(links <= 40, f"Too many symlinks in TLS {field}: {value}")
            target = entry.readlink()
            if target.is_absolute():
                path = Path("/")
            pending[:0] = target.parts[1:] if target.is_absolute() else target.parts
        else:
            require(info.st_mode & 0o022 == 0, f"TLS {field} must use root-controlled paths: {entry}")
            if pending:
                require(stat.S_ISDIR(info.st_mode), f"Expected a TLS directory: {entry}")
            path = entry
    info = path.stat()
    require(stat.S_ISREG(info.st_mode), f"Expected a regular TLS {field} file: {value}")
    if field == "key":
        require(stat.S_IMODE(info.st_mode) == 0o600, f"TLS private key must use mode 0600: {path}")
    return path


def port(value):
    require(type(value) is int and 1 <= value <= 65535, "Ports must be integers from 1 to 65535.")
    return value


def fields(obj, allowed):
    require(isinstance(obj, dict) and obj.keys() <= set(allowed.split()), "Unknown installation setting or invalid mapping.")


def sysprop(unit, key):
    return call("systemctl", "show", "--property", key, "--value", unit)


def identity(settings):
    # The password input is only needed before the initial credential exists.
    persistent = {key: value for key, value in settings.items() if key not in {"password_file", "min_password_bytes"}}
    return json.dumps(persistent, sort_keys=True).encode()


def agent_account(settings):
    return settings.get("agent_account", DEFAULT_AGENT)


def agent_state(settings):
    return AGENT.with_name(agent_account(settings)) if agent_account(settings) == ISOLATED_AGENT else AGENT


def canonical_origin(value):
    origin = urlsplit(value)
    host = origin.hostname or ""
    require(len(host) <= 253 and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                                     for label in host.split(".")), "Set origin to an HTTPS DNS name or IPv4 address.")
    # WHATWG URL parses a numeric final label as IPv4, including short,
    # octal and hexadecimal forms. Only dotted decimal survives unchanged.
    if re.fullmatch(r"[0-9]+|0x[0-9a-f]*", host.rsplit(".", 1)[-1]):
        try:
            ipaddress.IPv4Address(host)
        except ipaddress.AddressValueError:
            raise ValueError("Use a canonical dotted-decimal IPv4 origin.") from None
    https_port = origin.port if origin.port is not None else 443
    port(https_port)
    authority = host if https_port == 443 else f"{host}:{https_port}"
    require(value == f"https://{authority}", "Use a canonical HTTPS origin without a trailing slash.")
    return host, https_port, authority


def validate(source, release_root):
    fields(source, "host_mode origin web_port postgresql install_packages tls password_file min_password_bytes pg_major payload_sha256 local_agent")
    mode = source["host_mode"]
    host, https_port, authority = canonical_origin(source.get("origin", ""))
    pg = source.get("postgresql", {})
    fields(pg, "socket port major")
    expected_major = pg.get("major")
    require("major" not in pg or (mode == "shared" and type(expected_major) is int and expected_major in (16, 18)),
            "postgresql.major is an optional shared-host expectation (16 or 18).")
    local_agent = source.get("local_agent", "standard")
    require(local_agent == "standard" or (mode == "shared" and local_agent == "isolated"),
            "local_agent must be standard, or isolated on a shared host.")
    tls = source.get("tls", {})
    fields(tls, "mode ca_file listen certificate key")
    proxy = tls.get("mode")
    require(proxy in {"external", "nginx_existing", "nginx_private"}, "Select a supported tls.mode.")
    apt = source.get("install_packages", False)
    require(type(apt) is bool and (mode == "dedicated" or (not apt and proxy != "nginx_private")),
            "Shared hosts require prepared packages and either external or existing Nginx HTTPS.")
    minimum = source.get("min_password_bytes", 1)
    require(type(minimum) is int and 1 <= minimum <= 256, "min_password_bytes must be from 1 to 256.")
    result = dict(host_mode=mode, origin=source["origin"], hostname=host, https_port=https_port,
                  authority=authority, web_port=port(source.get("web_port", 8081)),
                  socket=normalized_path(pg.get("socket", "/run/postgresql")), pg_port=port(pg.get("port", 5432)),
                  pg_major=expected_major if mode == "shared" else source["pg_major"], payload_sha256=source["payload_sha256"],
                  proxy=proxy, install_packages=apt, min_password_bytes=minimum,
                  password_file=normalized_path(source["password_file"]) if "password_file" in source else "",
                  ca_file=normalized_path(tls["ca_file"]) if "ca_file" in tls else "")
    if local_agent == "isolated":
        result["agent_account"] = ISOLATED_AGENT
    socket_path = Path(result["socket"]).resolve()
    require(not any(socket_path.is_relative_to(path) for path in ("/tmp", "/var/tmp", "/home", "/root", "/run/user")),
            "Use a system-visible PostgreSQL socket outside private temporary and home directories.")
    require(result["web_port"] != https_port, "The web backend and HTTPS origin need different ports.")
    if proxy == "external":
        require(not {"listen", "certificate", "key"} & tls.keys(), "External HTTPS is configured outside Roadmapper.")
    else:
        result.update(listen=str(ipaddress.IPv4Address(tls["listen"])),
                      certificate=normalized_path(tls["certificate"]), key=normalized_path(tls["key"]))
    for key in ("ca_file", "certificate", "key", "password_file"):
        value = result.get(key)
        if value:
            path = (private_proxy_tls_path(value, key) if proxy == "nginx_private" and key in {"certificate", "key"}
                    else Path(value).resolve())
            require(all(not path.is_relative_to(root) for root in (CONFIG, STATE, AGENT, agent_state(result), PREFIX, release_root)),
                    f"Use an external path for {key}: {value}")
    return result


def ensure_free_port(address, port_number):
    with socket.socket() as probe:
        try:
            probe.bind((address, port_number))
        except OSError as error:
            raise ValueError(f"Listening address {address}:{port_number} is unavailable: {error.strerror}") from None


def nginx_command():
    start = sysprop("nginx.service", "ExecStart")
    require(sysprop("nginx.service", "ActiveState") == "active"
            and f"path={NGINX} " in start and not re.search(r" (?:-c|-p|-g(?! daemon on; master_process on;))", start),
            "Expected a running Ubuntu nginx.service using the default configuration.")
    return [NGINX]


def nginx_preflight(settings, configuration, target):
    includes = re.findall(r"(?:^|[;{}])\s*include\s+([^;{}]+)", configuration, flags=re.MULTILINE)
    require(any(fnmatch.fnmatchcase(str(target), entry.strip().strip("\"'")) for entry in includes),
            f"Existing Nginx has no include for {target}.")
    if settings["host_mode"] == "shared":
        check_nginx_listeners(settings, configuration)
        ensure_free_port(settings["listen"], settings["https_port"])


def require_fresh_paths(settings):
    for path in (CONFIG, STATE, agent_state(settings), PREFIX):
        require(not exists(path), f"Existing installation path: {path}. V4 requires a fresh installation.")


def claim(settings):
    # Recheck at the write boundary, even when called outside the playbook.
    require_fresh_paths(settings)
    for account in ("roadmapper-web", agent_account(settings)):
        for database in ("passwd", "group"):
            process = subprocess.run(["getent", database, account], capture_output=True, check=False)
            require(process.returncode == 2, f"Existing OS {database} entry: {account}")
    services = ["roadmapper.service", f"{agent_account(settings)}.service"]
    if settings["host_mode"] == "dedicated":
        services.append("roadmapper-proxy.service")
    for unit in services:
        require(sysprop(unit, "LoadState") == "not-found" and not sysprop(unit, "DropInPaths")
                and not exists(UNITS / unit) and not exists(UNITS / (unit + ".d")),
                f"Existing systemd unit or override: {unit}")
    ensure_free_port("127.0.0.1", settings["web_port"])
    if settings["proxy"] == "nginx_private":
        ensure_free_port(settings["listen"], settings["https_port"])
    if settings["proxy"] == "nginx_existing":
        nginx = nginx_command()
        parent = NGINX_SITE.parent
        require(parent.is_dir() and parent.resolve() == parent and parent.stat().st_uid == ROOT_UID
                and parent.stat().st_mode & 0o022 == 0, f"Expected a root-controlled Nginx sites directory: {parent}")
        require(not exists(NGINX_SITE), f"Existing Nginx site: {NGINX_SITE}")
        nginx_preflight(settings, call(*nginx, "-T"), NGINX_SITE)
    read_password(settings)
    # Reserve once. A failed partial installation requires inspection too.
    CONFIG.mkdir(mode=0o700)
    atomic(CONFIG / "install.json", identity(settings), exclusive=True)
    return True


def read_password(settings):
    path = Path(settings["password_file"])
    require(settings["password_file"], "Set password_file to a root-private file for initial operator provisioning.")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_mode & 0o077 == 0,
                f"Password input must be a private regular file owned by the installer: {path}")
        data = f.read(258)
    password = data.removesuffix(b"\n")
    try:
        password.decode("utf-8")
    except UnicodeError:
        raise ValueError("Password input must use UTF-8.") from None
    require(settings["min_password_bytes"] <= len(password) <= 256 and not any(c in password for c in b"\0\n\r"),
            "Password input is outside the configured byte limits or contains an invalid character.")
    return data


def install_payload(settings, payload, tree):
    from maintenance import extract, migrations, release_info
    from release_version import PUBLIC_VERSION

    with payload.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == settings["payload_sha256"],
                "Installation payload checksum changed.")
        stream.seek(0)
        extract(stream, tree)
    require(release_info(tree)[0] == PUBLIC_VERSION,
            f"Fresh install requires the {PUBLIC_VERSION} installation payload.")
    migrations(tree)


def check_install(settings, payload):
    require_fresh_paths(settings)
    require(re.fullmatch(r"[a-f0-9]{64}", settings["payload_sha256"]), "Invalid installation payload checksum.")
    with tempfile.TemporaryDirectory(prefix="roadmapper-install-check-") as directory:
        install_payload(settings, payload, Path(directory))


def release(settings, payload):
    from maintenance import controlled
    from release_version import PUBLIC_VERSION

    controlled(CONFIG, stat.S_ISDIR)
    marker = controlled(CONFIG / "install.json", stat.S_ISREG, private=True)
    require(marker.read_bytes() == identity(settings), "Missing or mismatched installation reservation.")
    controlled(PREFIX, stat.S_ISDIR)
    require(not any(PREFIX.iterdir()), f"Existing installation path: {PREFIX}")
    digest = settings["payload_sha256"]
    require(re.fullmatch(r"[a-f0-9]{64}", digest), "Invalid installation payload checksum.")
    with tempfile.TemporaryDirectory(dir=PREFIX) as temp:
        tree = Path(temp)
        install_payload(settings, payload, tree)
        require(call(tree / "bin/node", "--version").startswith("v24."), "Bundled Node.js 24 cannot run.")
        require(call(tree / "bin/roadmapper-agent", "-version") == PUBLIC_VERSION, "Bundled agent version differs.")
        tree.rename(PREFIX / digest)
    (PREFIX / "current").symlink_to(digest)
    return True


def tls_check(settings):
    ca = settings["ca_file"]
    if ca:
        path = Path(ca)
        require(path.is_file() and path.stat().st_size <= 64 * 1024, f"Expected a readable CA bundle up to 64 KiB: {ca}")
        call("openssl", "x509", "-in", ca, "-noout")
    if settings["proxy"] == "external":
        return
    cert, key = settings["certificate"], settings["key"]
    host = settings["hostname"]
    try:
        ipaddress.IPv4Address(host)
        verify = "-verify_ip"
    except ipaddress.AddressValueError:
        verify = "-verify_hostname"
    san_type = "IP Address:" if verify == "-verify_ip" else "DNS:"
    require(san_type in call("openssl", "x509", "-in", cert, "-noout", "-ext", "subjectAltName"),
            f"TLS certificate requires a subjectAltName for {host}: {cert}")
    trust = ["-CAfile", ca, "-no-CApath", "-no-CAstore"] if ca else []
    call("openssl", "verify", "-purpose", "sslserver", verify, host, *trust, "-untrusted", cert, cert)
    require(call("openssl", "x509", "-in", cert, "-pubkey", "-noout") ==
            call("openssl", "pkey", "-in", key, "-passin", "pass:", "-pubout"),
            f"TLS private key does not match the certificate: {key}")


def check_nginx_listeners(settings, configuration):
    # A specific IPv4 listen can shadow wildcard vhosts on the same address.
    # Join the existing address group instead of creating a competing group.
    directives = re.findall(r"(?:^|[;{}])\s*listen\s+([^;{}]+)", configuration, flags=re.MULTILINE)
    for directive in directives:
        endpoint, *options = directive.split()
        if endpoint.isdecimal():
            address, port_text = "0.0.0.0", endpoint
        elif ":" in endpoint:
            address, port_text = endpoint.rsplit(":", 1)
            address = "0.0.0.0" if address == "*" else address
        else:
            continue
        if port_text != str(settings["https_port"]):
            continue
        require(settings["host_mode"] != "shared",
                "Shared-host HTTPS requires a separate port unused by existing Nginx listeners.")
        selected = settings["listen"]
        if address.startswith("[") and "ipv6only=off" not in options:
            continue
        if address != selected:
            require(address not in {"0.0.0.0", "[::]"} and selected != "0.0.0.0",
                    "Use the existing Nginx IPv4 listen group for this port to preserve wildcard vhosts.")
        else:
            require("ssl" in options and not {"proxy_protocol", "quic"} & set(options),
                    "The existing Nginx listener is incompatible with ordinary HTTPS on this port.")


def nginx_site(settings, source, target, loaded, nginx, reload):
    require(not target.is_symlink() and (not exists(target) or target.is_file()), f"Unexpected Nginx site: {target}")
    content = source.read_bytes()
    present = exists(target)
    require(not present or target.read_bytes() == content, f"Existing Nginx site differs: {target}")
    digest = hashlib.sha256(content).hexdigest().encode()
    if present and loaded.is_file() and loaded.read_bytes() == digest:
        return False
    if not present:
        configuration = call(*nginx, "-T")
        if settings["host_mode"] == "shared":
            nginx_preflight(settings, configuration, target)
        else:
            check_nginx_listeners(settings, configuration)
        atomic(target, content, 0o644, exclusive=True)
    try:
        checked = subprocess.run([*nginx, "-T"], check=True, timeout=30, text=True, capture_output=True)
        require(f"# configuration file {target}:" in checked.stdout,
                f"Existing Nginx does not include {target}.")
        require("conflicting server name" not in checked.stderr,
                "Nginx reports a conflicting server name. Choose an unused HTTPS identity.")
        if settings["host_mode"] == "dedicated":
            names = re.findall(r"(?:^|[;{}])\s*server_name\s+([^;{}]+)", checked.stdout, flags=re.MULTILINE)
            require(sum(settings["hostname"] in line.split() for line in names) == 1,
                    "The HTTPS hostname already occurs in another Nginx server block.")
        call(*reload)
    except (ValueError, subprocess.SubprocessError, OSError):
        if not present:
            target.unlink()
        raise
    atomic(loaded, digest)
    return True


def local_agent_files(settings, agent_id):
    return dict(origin=settings["origin"], agent_id=str(uuid.UUID(str(agent_id))),
                token_file=f"/run/credentials/{agent_account(settings)}.service/agent-token",
                ca_file=str(CONFIG / "agent-ca.pem") if settings["ca_file"] else "",
                spool_directory=str(agent_state(settings) / "spool"),
                workspace_root=str(agent_state(settings) / "workspaces"))


def verified_login(origin, ca, user=None):
    run_as = ["runuser", "-u", user, "--"] if user else []
    trust = ["--cacert", str(ca)] if ca else []
    curl = [*run_as, "curl", "-q", "--noproxy", "*", "--proto", "=https", "--silent",
            "--show-error", "--max-time", "3", *trust, "--output", "/dev/null", "--write-out"]
    code = call(*curl, "%{http_code}", origin + "/login")
    require(code == "200", f"Expected HTTP 200 at {origin}/login.")
    challenge = call(*curl, "%{http_code} %header{www-authenticate}", origin + "/mcp")
    require(challenge == '401 Bearer realm="Roadmapper MCP"',
            f"Expected the Roadmapper MCP bearer challenge at {origin}/mcp.")


def main():
    action, *args = sys.argv[1:]
    settings = json.load(sys.stdin)
    if action == "validate":
        print(json.dumps(validate(settings, Path(args[0]))))
        return
    if action == "check-install":
        check_install(settings, Path(args[0]))
        changed = False
    elif action == "claim":
        changed = claim(settings)
    elif action == "tls":
        tls_check(settings)
        changed = False
    elif action == "release":
        changed = release(settings, Path(args[0]))
    elif action == "nginx":
        changed = nginx_site(settings, CONFIG / "site.conf", NGINX_SITE,
                             CONFIG / "nginx-loaded", nginx_command(), ["systemctl", "reload", "nginx.service"])
    elif action == "https":
        verified_login(settings["origin"], CONFIG / "agent-ca.pem" if settings["ca_file"] else None, agent_account(settings))
        changed = False
    else:
        raise ValueError(f"Unknown host operation: {action}")
    print("changed" if changed else "ok")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        print(f"Roadmapper installation: {error}", file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.strip(), file=sys.stderr)
        sys.exit(1)
