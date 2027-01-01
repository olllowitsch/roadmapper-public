#!/usr/bin/python3
"""Broker for temporary PostgreSQL test databases on an enrolled host."""
import contextlib
import ipaddress
import json
import os
import re
import secrets
import select
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time

ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
PORT = 5432
LEASE_SECONDS = 3600


class Refused(Exception):
    pass


def read_exact(connection, length):
    data = bytearray()
    while len(data) < length:
        block = connection.recv(length - len(data))
        if not block:
            raise OSError("closed socket")
        data.extend(block)
    return bytes(data)


def startup(connection, name):
    for _ in range(3):
        size, version = struct.unpack("!II", read_exact(connection, 8))
        if size == 8 and version in (80877103, 80877104):
            connection.sendall(b"N")  # Unix transport. PostgreSQL gets a fresh startup packet.
            continue
        if version != 196608 or not 9 <= size <= 8192:
            raise Refused("Unsupported PostgreSQL startup request.")
        fields = read_exact(connection, size - 8).split(b"\0")
        break
    else:
        raise Refused("Too many PostgreSQL negotiation requests.")
    if fields[-2:] != [b"", b""] or len(fields) % 2:
        raise Refused("Invalid PostgreSQL connection parameters.")
    options = dict(zip(fields[:-2:2], fields[1:-2:2]))
    if (len(options) * 2 != len(fields) - 2 or b"replication" in options or
            options.get(b"user") != name or options.get(b"database", name) != name):
        raise Refused("Only the leased test role and database are authorized.")
    content = b"user\0" + name + b"\0database\0" + name + b"\0client_encoding\0UTF8\0\0"
    return struct.pack("!II", len(content) + 8, 196608) + content


class Lease:
    def __init__(self, identity):
        self.identity = identity
        self.name = "rmtest_" + secrets.token_hex(16)
        self.token = secrets.token_hex(32)
        self.connections = set()


class Broker(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, settings):
        self.settings = settings
        self.port = settings.get("port", PORT)
        self.pg_socket = os.path.join(settings["postgres_socket_dir"], f".s.PGSQL.{self.port}")
        if (not NAME.fullmatch(settings["maintenance_role"]) or not NAME.fullmatch(settings["maintenance_db"]) or
                not os.path.isabs(self.pg_socket) or type(self.port) is not int or not 0 < self.port < 65536):
            raise ValueError("Invalid PostgreSQL provisioning.")
        self.active = {}
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(64)
        super().__init__(settings["control_socket"], Request)

    def verify_request(self, request, address):
        uid = struct.unpack("3i", request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
        return uid == self.settings["agent_uid"] and self.slots.acquire(blocking=False)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def sql(self, command, identity=None, *, require_reject=False, tcp_host=None):
        role, database = identity if identity else (self.settings["maintenance_role"], self.settings["maintenance_db"])
        try:
            result = subprocess.run(
                ["/usr/lib/postgresql/16/bin/psql", "-XqAtw", "-v", "ON_ERROR_STOP=1",
                 "-h", tcp_host or os.path.dirname(self.pg_socket), "-p", str(self.port), "-U", role, "-d", database],
                input=command, text=True, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE if require_reject else subprocess.DEVNULL,
                check=not require_reject, timeout=8,
                env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "PGCONNECT_TIMEOUT": "3",
                     "PGPASSFILE": "/dev/null", "PGSSLMODE": "disable", "PGGSSENCMODE": "disable"},
            )
        except subprocess.TimeoutExpired as exc:
            raise Refused("PostgreSQL operation timed out.") from exc
        except subprocess.CalledProcessError as exc:
            raise Refused("PostgreSQL operation failed. Check the broker role, peer rules and database availability.") from exc
        if require_reject:
            transport = "TCP" if tcp_host else "local"
            host = tcp_host or "[local]"
            denial = f'pg_hba.conf rejects connection for host "{host}", user "{role}", database "{database}"'
            if result.returncode != 2 or denial not in result.stderr:
                raise Refused(f"Could not confirm the effective {transport} reject rule for test roles. Check the loaded pg_hba.conf rules.")
        return result.stdout.strip()

    def loopback_hosts(self):
        listeners = self.sql("SHOW listen_addresses;")
        if not listeners:
            return []
        hosts = set()
        for item in listeners.split(","):
            address = item.strip().lower()
            if address in ("*", "0.0.0.0"):
                hosts.add("127.0.0.1")
            if address in ("*", "::"):
                hosts.add("::1")
            if address == "localhost":
                try:
                    hosts.update(info[4][0] for info in socket.getaddrinfo("localhost", self.port, type=socket.SOCK_STREAM)
                                 if ipaddress.ip_address(info[4][0]).is_loopback)
                except socket.gaierror as exc:
                    raise Refused("Cannot resolve PostgreSQL localhost for the TCP reject probe.") from exc
            else:
                with contextlib.suppress(ValueError):
                    ip = ipaddress.ip_address(address)
                    if ip.is_loopback:
                        hosts.add(str(ip))
        if not hosts:
            raise Refused("PostgreSQL TCP is enabled without a verifiable loopback listener.")
        return sorted(hosts)

    def preflight(self):
        try:
            self.sql("""
SELECT 1 / CASE WHEN rolcreatedb AND rolcreaterole AND NOT rolsuper
  AND (SELECT array_agg(type || ' ' || database[1] || ' ' || auth_method ORDER BY rule_number)
         FROM pg_hba_file_rules WHERE rule_number IN (1, 2, 3) AND error IS NULL
           AND user_name = ARRAY['/^rmtest_[0-9a-f]{32}$']::text[]
           AND cardinality(database) = 1
           AND ((rule_number = 1 AND options = ARRAY['map=roadmapper_test_peer']::text[])
             OR (rule_number = 2 AND type = 'local') OR (rule_number = 3 AND address = 'all')))
        = ARRAY['local sameuser peer','local all reject','host all reject']::text[]
  THEN 1 ELSE 0 END FROM pg_roles WHERE rolname=current_user;
""")
        except Refused as exc:
            raise Refused("PostgreSQL preflight failed. Check the broker role, instance and first test-role peer/reject rules.") from exc

    def provision(self, lease):
        name = lease.name
        self.sql(f"""
CREATE ROLE {name} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 8;
GRANT {name} TO CURRENT_USER WITH INHERIT TRUE;
CREATE DATABASE {name} TEMPLATE template0 ALLOW_CONNECTIONS false;
REVOKE ALL ON DATABASE {name} FROM PUBLIC;
GRANT CONNECT, CREATE, TEMP ON DATABASE {name} TO {name};
ALTER DATABASE {name} ALLOW_CONNECTIONS true;
""")
        # The broker owns the database and applies the isolated schema grant inside it.
        self.sql_in_database(name, f"GRANT USAGE, CREATE ON SCHEMA public TO {name};")
        try:
            self.sql("SELECT 1;", identity=(name, name))
        except Refused as exc:
            raise Refused(f"Test role login failed. Check the effective peer mapping roadmapper_test_peer. {exc}") from exc
        # Stay inside the temporary database while deliberately missing the sameuser rule.
        # A missing HBA entry or an unrelated authentication failure is not an explicit reject.
        unmatched_role = name[:-1] + ("0" if name[-1] != "0" else "1")
        self.sql("", identity=(unmatched_role, name), require_reject=True)
        # Only the temporary identity may reach TCP. Never send SQL or maintenance credentials.
        for host in self.loopback_hosts():
            self.sql("", identity=(name, name), require_reject=True, tcp_host=host)

    def sql_in_database(self, database, command):
        self.sql(command, (self.settings["maintenance_role"], database))

    def cleanup(self, lease):
        name = lease.name
        with self.lock:
            self.active.pop(lease.token, None)
            for stream in lease.connections:
                with contextlib.suppress(OSError):
                    stream.shutdown(socket.SHUT_RDWR)
        self.sql(f"DROP DATABASE IF EXISTS {name} WITH (FORCE);\nDROP ROLE IF EXISTS {name};")

    def authorize(self, data):
        owner = "milestone_run_id" if "milestone_run_id" in data else "revision"
        if (set(data) != {"operation", "agent", "workspace", "job", owner, "execution", "source"} or
                any(not isinstance(data.get(key), str) or not ID.fullmatch(data[key])
                    for key in ("agent", "workspace", "job", owner, "execution")) or
                data["agent"] != self.settings["agent_id"] or data["source"] not in ("code", "base", "candidate") or
                data["source"] not in self.settings["workspaces"].get(data["workspace"], [])):
            raise Refused("Workspace, agent or source role is not authorized by the test database broker.")
        return {key: value for key, value in data.items() if key != "operation"}


class Request(socketserver.BaseRequestHandler):
    def send(self, data):
        self.request.sendall(json.dumps(data, separators=(",", ":")).encode() + b"\n")

    def line(self):
        value = bytearray()
        while len(value) < 2048:
            byte = read_exact(self.request, 1)
            if byte == b"\n":
                return json.loads(value)
            value.extend(byte)
        raise Refused("Administrative request exceeds the protocol limit.")

    def handle(self):
        self.request.settimeout(5)
        try:
            data = self.line()
            if not isinstance(data, dict):
                raise Refused("Invalid administrative request.")
            operation = data.get("operation")
            if operation == "attach":
                return self.attach(data)
            if operation not in ("probe", "lease"):
                raise Refused("Unsupported administrative operation. Only PostgreSQL test leases are authorized.")
            identity = self.server.authorize(data)
            self.lease(identity, probe=operation == "probe")
        except Refused as exc:
            with contextlib.suppress(OSError):
                self.send({"state": "blocked", "reason": str(exc)})
        except (ValueError, KeyError, TypeError, OSError):
            with contextlib.suppress(OSError):
                self.send({"state": "blocked", "reason": "Invalid or incomplete administrative request."})

    def lease(self, identity, *, probe):
        lease = Lease(identity)
        started = time.monotonic()
        operation = "postgres-probe" if probe else "postgres-lease"
        outcome = "blocked"
        provision_attempted = False
        with self.server.lock:
            if len(self.server.active) >= 8 or any(item.identity == identity for item in self.server.active.values()):
                raise Refused("Too many leases or a lease for this execution and role is already held.")
            self.server.active[lease.token] = lease
        print(json.dumps({"operation": operation, "state": "provisioning", "database": lease.name, **identity}), flush=True)
        try:
            self.server.preflight()
            provision_attempted = True
            self.server.provision(lease)
            if probe:
                # PostgreSQL must accept this temporary role using the rules it has loaded.
                outcome = "checked"
            else:
                self.send({"state": "ready", "binding": identity, "name": lease.name, "token": lease.token})
                self.request.settimeout(LEASE_SECONDS)
                signal = self.request.recv(1)
                outcome = "released" if signal == b"\n" else "abandoned" if not signal else "invalid release"
        except TimeoutError:
            outcome = "expired"
        finally:
            clean = True
            try:
                if provision_attempted:
                    self.server.cleanup(lease)
                else:
                    with self.server.lock:
                        self.server.active.pop(lease.token, None)
            except Refused:
                clean = False
            print(json.dumps({"operation": operation, "state": outcome, "cleanup": clean,
                              "exit": 0 if clean and outcome in ("checked", "released") else 124 if clean and outcome == "expired" else 125,
                              "duration_ms": round((time.monotonic() - started) * 1000),
                              "database": lease.name, **identity}), flush=True)
            if outcome == "released":
                self.send({"state": "cleaned" if clean else "blocked",
                           "reason": "" if clean else "PostgreSQL cleanup needs operator reconciliation."})
        if probe:
            if outcome != "checked" or not clean:
                raise Refused("PostgreSQL readiness probe did not complete with confirmed cleanup.")
            self.send({"state": "ready", "binding": identity})

    def attach(self, data):
        if set(data) != {"operation", "token"} or not isinstance(data["token"], str):
            raise Refused("Invalid test database lease.")
        with socket.socket(socket.AF_UNIX) as upstream:
            with self.server.lock:
                lease = self.server.active.get(data["token"])
                if not lease or len(lease.connections) >= 16:
                    raise Refused("Test database lease is unavailable.")
                lease.connections.add(upstream)
                lease.connections.add(self.request)
            try:
                packet = startup(self.request, lease.name.encode())
                upstream.settimeout(5)
                with self.server.lock:
                    if self.server.active.get(lease.token) is not lease:
                        raise Refused("Test database lease is unavailable.")
                    upstream.connect(self.server.pg_socket)
                upstream.sendall(packet)
                while True:
                    readable, _, _ = select.select([self.request, upstream], [], [], LEASE_SECONDS)
                    if not readable:
                        return
                    for stream in readable:
                        data = stream.recv(65536)
                        if not data:
                            return
                        (upstream if stream is self.request else self.request).sendall(data)
            except Refused:
                message = b"SFATAL\0C28000\0MOnly the leased PostgreSQL role and database are authorized.\0\0"
                self.request.sendall(b"E" + struct.pack("!I", len(message) + 4) + message)
            finally:
                with self.server.lock:
                    lease.connections.discard(upstream)
                    lease.connections.discard(self.request)


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as config:
        settings = json.load(config)
    if type(settings["agent_uid"]) is not int or settings["agent_uid"] <= 0 or settings["agent_uid"] == os.geteuid() or os.geteuid() == 0:
        raise ValueError("The broker and opted-in agent require separate unprivileged OS identities.")
    original = os.umask(0o117)  # 0660 on the control socket in the pre-provisioned directory.
    try:
        broker = Broker(settings)
    finally:
        os.umask(original)
    with broker:
        try:
            broker.serve_forever()
        finally:
            os.unlink(settings["control_socket"])
