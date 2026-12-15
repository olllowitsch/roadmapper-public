"""PostgreSQL backup inventory, admission checks and restore verification."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

from backup_common import (ENV, SPOOL, UUID, command, output, read_json, require)

ROLE_SQL = """BEGIN;
CREATE ROLE roadmapper_owner NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE "roadmapper-web" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
COMMIT;"""
EXPECTED_ROLES = [
    ["roadmapper-web", True, False, False, False, False, False, False, -1, True, True, True],
    ["roadmapper_owner", False, False, False, False, False, True, False, -1, True, True, True],
]


class Database:
    def __init__(self, major, log):
        self.bin = Path("/usr/lib/postgresql") / str(major) / "bin"
        self.log = log
        self.version = self.sql("postgres", "SHOW server_version_num")
        require(re.fullmatch(str(major) + r"\d{4}", self.version), "Unexpected local PostgreSQL major version.")

    def pg(self, program, *args, account="postgres", role=None, **kwargs):
        options = "-c lock_timeout=5000 -c statement_timeout=0 -c timezone=UTC -c datestyle=ISO,MDY"
        if account == "postgres":
            options += " -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0"
        return command("runuser", "-u", account, "--", self.bin / program, "-w",
                       "-h", "/run/postgresql", "-p", "5432", "-U", role or account, *args, log=self.log,
                       env={**ENV, "PGCONNECT_TIMEOUT": "3", "PGOPTIONS": options}, **kwargs)

    def sql(self, db, sql, account="postgres"):
        return self.pg("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql,
                       account=account).stdout.decode().rstrip("\n")

    def json(self, sql, db="roadmapper"):
        return json.loads(self.sql(db, sql))

    def peer(self):
        require(self.sql("roadmapper", "SELECT current_user", account="roadmapper-web") == "roadmapper-web",
                "The local web service account must connect using PostgreSQL peer authentication.")
        foreign = self.pg("psql", "-XAtq", "-d", "roadmapper", "-c", "SELECT current_user",
                          account="nobody", role="roadmapper-web", check=False)
        require(foreign.returncode != 0, "An unrelated OS account could connect as the Roadmapper web role.")

    def target_peer_rules(self):
        rules = self.sql("postgres", """
          SELECT type || ':' || array_to_string(database, ',') || ':' ||
                 array_to_string(user_name, ',') || ':' || auth_method || ':' ||
                 coalesce(array_to_string(options, ','), '')
          FROM pg_hba_file_rules WHERE type='local' ORDER BY rule_number LIMIT 2
        """).splitlines()
        require(bool(rules) and (rules[0] == "local:all:all:peer:" or
                                rules == ["local:all:postgres:peer:", "local:all:all:peer:"]),
                "Configure the regular Ubuntu PostgreSQL local peer rules on the target.")

    def fresh(self):
        require(self.sql("postgres", """
          SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname='roadmapper')
             AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('roadmapper-web','roadmapper_owner'))
        """) == "t", "A Roadmapper database or role already exists on the target.")

    def roles(self):
        roles = self.json("""
          SELECT json_agg(json_build_array(rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
             rolreplication, rolinherit, rolbypassrls, rolconnlimit, rolvaliduntil IS NULL, rolpassword IS NULL,
             NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid = pg_authid.oid OR member = pg_authid.oid
                       OR grantor = pg_authid.oid)) ORDER BY rolname COLLATE "C")
          FROM pg_authid WHERE rolname IN ('roadmapper-web','roadmapper_owner')
        """, db="postgres")
        require(roles == EXPECTED_ROLES, "The database roles differ from the supported peer-auth installation.")
        require(self.sql("roadmapper", """
          SELECT NOT EXISTS (
             SELECT FROM pg_shdepend d
             WHERE (d.dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
                     OR (d.classid='pg_database'::regclass
                         AND d.objid=(SELECT oid FROM pg_database WHERE datname=current_database())))
               AND (
                 d.refclassid='pg_tablespace'::regclass OR
                 (d.refclassid='pg_authid'::regclass AND d.refobjid NOT IN
                    (SELECT oid FROM pg_roles WHERE rolname IN ('postgres','roadmapper-web','roadmapper_owner','pg_database_owner')))
               )
          ) AND NOT EXISTS (
             SELECT FROM pg_db_role_setting s WHERE s.setdatabase=0 AND s.setrole IN
                (SELECT oid FROM pg_roles WHERE rolname IN ('roadmapper-web','roadmapper_owner'))
          ) AND EXISTS (
             SELECT FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
             WHERE d.datname=current_database() AND r.rolname='roadmapper_owner'
               AND d.dattablespace=(SELECT oid FROM pg_tablespace WHERE spcname='pg_default')
               AND NOT EXISTS (SELECT FROM aclexplode(coalesce(d.datacl,acldefault('d',d.datdba)))
                               WHERE grantee=0 AND privilege_type='CONNECT')
          )
        """) == "t", "Database ownership, role settings, ACLs or tablespaces lie outside the regular installation.")
        return roles

    def connection_limit(self, expected):
        require(self.sql("roadmapper", "SELECT datconnlimit FROM pg_database WHERE datname=current_database()")
                == str(expected), "Unexpected connection limit on the Roadmapper database.")

    def fence(self, limit):
        assert limit in (-1, 0)
        self.sql("postgres", f"ALTER DATABASE roadmapper CONNECTION LIMIT {limit}")

    def no_clients(self):
        require(self.sql("roadmapper", """
          SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
            AND pid <> pg_backend_pid() AND backend_type NOT IN ('autovacuum worker','parallel worker'))
          AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
          AND NOT EXISTS (SELECT FROM pg_subscription WHERE subdbid=(SELECT oid FROM pg_database
            WHERE datname=current_database()))
          AND NOT EXISTS (SELECT FROM pg_replication_slots WHERE database=current_database())
        """) == "t", "A database writer, prepared transaction or replication configuration is present.")

    def dump(self, path):
        with path.open("xb") as file:
            # Restores must require a fresh sign-in and never resurrect a revoked cookie.
            self.pg("pg_dump", "--create", "--format=custom", "--lock-wait-timeout=5000",
                    "--exclude-table-data=public.operator_sessions", "-d", "roadmapper", stdout=file)
        self.check_dump(path)

    def check_dump(self, path):
        with path.open("rb") as file:
            listing = self.pg("pg_restore", "--create", "--list", stdin=file).stdout
        databases = re.findall(rb"^[0-9]+; [0-9]+ [0-9]+ DATABASE - (.+)$", listing, re.M)
        require(databases == [b"roadmapper roadmapper_owner"], "Database archive lacks the expected Roadmapper ownership metadata.")

    def restore(self, path):
        self.sql("postgres", ROLE_SQL)
        with path.open("rb") as file:
            self.pg("pg_restore", "--create", "--exit-on-error", "-d", "postgres", stdin=file,
                    stdout=subprocess.DEVNULL)
        self.connection_limit(0)
        self.no_clients()
        if self.sql("roadmapper", "SELECT to_regclass('public.operator_sessions') IS NOT NULL") == "t":
            self.sql("roadmapper", "DELETE FROM public.operator_sessions")

    def fingerprint(self, private):
        # Exclude random psql restriction keys, server/client version comments
        # and the client-side timeout default added by newer PostgreSQL clients.
        with (private / "schema.sql").open("w+b") as schema:
            self.pg("pg_dump", "--create", "--schema-only", "-d", "roadmapper", stdout=schema)
            schema.seek(0)
            schema_hash = hashlib.sha256()
            for line in schema:
                if not line.startswith((b"--", b"\\restrict ", b"\\unrestrict ", b"SET transaction_timeout")):
                    schema_hash.update(line)
        tables = self.json("""
          SELECT json_agg(quote_ident(n.nspname)||'.'||quote_ident(c.relname) ORDER BY n.nspname, c.relname)
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE c.relkind IN ('r','p','m','S') AND n.nspname NOT IN ('pg_catalog','information_schema')
            AND n.nspname NOT LIKE 'pg_toast%'
        """)
        require(tables and all(re.fullmatch(r"public\.[a-z_0-9]+", table) for table in tables),
                "Unexpected table layout in the Roadmapper database.")
        contents = {}
        for table in (name for name in tables if name != "public.operator_sessions"):
            # Sort by the serialized row itself, without relying on dynamic OIDs.
            with (private / "rows").open("w+b") as rows:
                self.pg("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "roadmapper", "-c",
                        f'COPY (SELECT row_to_json(t)::text FROM {table} t '
                        'ORDER BY row_to_json(t)::text COLLATE "C") TO STDOUT', stdout=rows)
                rows.seek(0)
                contents[table] = hashlib.file_digest(rows, "sha256").hexdigest()
        return {"schema": schema_hash.hexdigest(), "tables": contents, "roles": self.roles()}

    def inventory(self, agent_id, token_hash):
        require(UUID.fullmatch(agent_id) and re.fullmatch(r"[a-f0-9]{64}", token_hash), "Invalid local Agent identity.")
        require(self.sql("roadmapper", """
            SELECT count(*) = max(version) AND min(version) = 1 AND max(version) IN (20, 21)
            FROM public.schema_migrations
        """) == "t", "Schema 020 or 021 is required.")
        require(self.sql("roadmapper", f"""
            SELECT count(*)=1 AND bool_and(id='{agent_id}' AND enabled AND token_sha256=decode('{token_hash}','hex'))
            FROM public.agents
        """) == "t", "A single enabled local Agent with matching identity is required for a complete backup.")
        workspaces = self.json("""
            SELECT coalesce(json_agg(w ORDER BY w.working_directory, w.repository_path), '[]') FROM (
                SELECT working_directory, repository_path FROM public.workspaces
                UNION
                SELECT working_directory, NULL FROM public.jobs WHERE status IN ('queued','running')
                UNION
                SELECT g.workspace_directory, g.repository_path FROM public.git_operations g
                  JOIN public.checkpoint_revisions r ON r.id=g.revision_id
                  JOIN public.checkpoint_versions v ON v.id=r.checkpoint_version_id
                  WHERE v.status='in_progress' AND g.status IN ('succeeded','dispatched','unclear')
                UNION
                SELECT workspace_directory, repository_path FROM public.product_releases WHERE state <> 'published'
            ) w
        """)
        active_trees = self.json("""
            SELECT coalesce(json_agg(row_to_json(g) ORDER BY g.revision_id), '[]') FROM (
              SELECT DISTINCT ON (o.revision_id) o.revision_id, o.repository_path, o.workspace_directory
              FROM public.git_operations o
              JOIN public.checkpoint_revisions r ON r.id=o.revision_id
              JOIN public.checkpoint_versions v ON v.id=r.checkpoint_version_id
              WHERE v.status='in_progress' AND o.status='succeeded'
                AND NOT EXISTS (SELECT FROM public.git_operations replaced
                                WHERE replaced.replaces_operation_id=o.id AND replaced.status='succeeded')
                AND r.revision_number = (SELECT max(previous.revision_number) FROM public.checkpoint_revisions previous
                                  WHERE previous.checkpoint_version_id=v.id)
              ORDER BY o.revision_id, o.requested_at DESC, o.id
            ) g
        """)
        sessions = int(self.sql("roadmapper", "SELECT count(DISTINCT session_id) FROM public.jobs"))
        return {"workspaces": workspaces, "active_trees": active_trees, "codex_session_ids": sessions}

    def heartbeat_after(self, agent_id, stamp):
        # Both values come from the already verified local PostgreSQL inventory.
        require(UUID.fullmatch(agent_id) and re.fullmatch(r"[0-9 .:+-]+", stamp), "Invalid Agent heartbeat metadata.")
        return self.sql("roadmapper", f"""
          SELECT EXISTS (SELECT FROM public.agents
            WHERE id='{agent_id}' AND enabled AND last_seen_at > '{stamp}'::timestamptz)
        """) == "t"

    def verify_pending(self):
        pending = self.json("""
            SELECT coalesce(json_agg(j), '[]') FROM (
               SELECT id, execution_id, managed_execution, live_output, launch_id
               FROM public.jobs WHERE status IN ('queued','running')
            ) j
        """)
        for job in pending:
            require(job["execution_id"] and job["managed_execution"],
                    "Queued or running work has no verifiable durable result. Let it finish and retry.")
            directory = SPOOL / job["id"]
            order_path = directory / "order.json"
            if not order_path.exists():
                order_path = directory / "unstarted.json"
            require(order_path.is_file() and (directory / "result.json").is_file(),
                    "Queued or running work has no verifiable durable result. Let it finish and retry.")
            order = read_json(order_path)
            result = read_json(directory / "result.json")
            launch_path = directory / "launch.json"
            launch = read_json(launch_path) if launch_path.exists() else None
            require(order["id"] == job["id"] and order["execution_id"] == job["execution_id"]
                    and isinstance(result.get("finished_at"), str) and result["finished_at"]
                    and (job["launch_id"] is None or launch == job["launch_id"])
                    and (not result.get("launch_id") or result["launch_id"] == launch),
                    "A pending job result does not match the recorded execution.")
            if job["live_output"]:
                require(type(result.get("final_sequence")) is int and 0 <= result["final_sequence"] <= 8192,
                        "A pending job has an incomplete output receipt.")
                for sequence in range(1, result["final_sequence"] + 1):
                    block = read_json(directory / f"output-{sequence:06}.json")
                    require(block["sequence_number"] == sequence and block["stream"] in ("stdout", "stderr")
                            and isinstance(block["content"], str), "A pending job has an incomplete output receipt.")

        operations = self.json("""
          SELECT coalesce(json_agg(x), '[]') FROM (
             SELECT id, status AS state, attempt, CASE WHEN replaces_operation_id IS NULL THEN 'initial' ELSE 'restart' END AS kind
                FROM public.git_operations WHERE status IN ('queued','dispatched')
             UNION ALL
             SELECT git_operation_id, state, attempt, 'acceptance'
                FROM public.checkpoint_acceptances WHERE state IN ('inspect_queued','inspecting','apply_queued','applying')
             UNION ALL
             SELECT id, state, attempt, 'release' FROM public.product_releases WHERE state IN ('queued','dispatched')
          ) x
        """)
        for item in operations:
            require(item["state"] not in ("queued", "inspect_queued", "apply_queued"),
                    "Queued Git work needs to finish before backup.")
            identifier, kind, attempt = item["id"], item["kind"], item["attempt"]
            if kind == "acceptance":
                path = SPOOL / f"git-accept-{identifier}" / f"result-{attempt}.json"
            elif kind in ("release", "restart", "set_aside"):
                prefix = "release" if kind == "release" else "restart"
                path = SPOOL / f"git-{prefix}-{identifier}" / f"attempt-{attempt}" / "result.json"
            else:
                path = SPOOL / f"git-{identifier}" / "result.json"
            require(path.is_file() and isinstance(read_json(path), dict),
                    "A Git operation has no verifiable durable result. Let it finish and retry.")
