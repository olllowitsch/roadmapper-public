"""Prepare and verify the Roadmapper-owned database via the selected local socket."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import uuid

from host import CONFIG, PREFIX, STATE, atomic, call, exists, local_agent_files, read_password, require

from release_version import check_migrations, migration_history

PG_ROOT = Path("/usr/lib/postgresql")
DB = "roadmapper"
OWNER = "roadmapper_owner"
WEB = "roadmapper-web"
PARAMETERS = ("log_error_verbosity", "log_parameter_max_length", "log_parameter_max_length_on_error")
MIGRATION_TABLE_GRANTS = {
    "agent_events": ("INSERT",),
    "backlog_revisions": ("INSERT", "SELECT"),
    "codex_quota_snapshots": ("INSERT", "SELECT"),
    "codex_quota_windows": ("INSERT", "SELECT"),
    "mcp_workspace_requests": ("INSERT", "SELECT"),
    "milestone_fixes_findings": ("INSERT", "SELECT"),
    "milestone_review_findings": ("INSERT", "SELECT"),
    "quota_source_stops": ("INSERT", "SELECT", "UPDATE"),
    "roadmap_planning_decisions": ("INSERT", "SELECT"),
    "roadmap_planning_reviews": ("INSERT", "SELECT"),
}
MIGRATION_ACL_TABLES = ", ".join(f"'{name}'" for name in (*MIGRATION_TABLE_GRANTS, "instance_settings"))


class Database:
    def __init__(self, settings, cfg=CONFIG, state=STATE, release=PREFIX / "current", pg_bin=None):
        self.settings = settings
        self.cfg = cfg
        self.state = state
        self.release = release
        self.bin = pg_bin or PG_ROOT / str(settings["pg_major"]) / "bin"
        self.changed = False

    def command(self, executable, *args, db=DB, os_user="postgres", role="postgres", owner=False, private=False):
        options = f"-c role={OWNER}" if owner else ""
        if private:
            options += " -c log_error_verbosity=terse -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0"
        return ["runuser", "-u", os_user, "--", "env", "-i", "PATH=/usr/bin:/bin", "LC_ALL=C",
                f"PGHOST={self.settings['socket']}", f"PGPORT={self.settings['pg_port']}", f"PGDATABASE={db}",
                f"PGUSER={role}", "PGCONNECT_TIMEOUT=3", f"PGOPTIONS={options}", executable, *args]

    def rows(self, sql, **options):
        return call(*self.command(self.bin / "psql", "-XAtqw", "-v", "ON_ERROR_STOP=1", "-c", sql, **options))

    def admin(self, sql):
        return self.rows(sql, db="postgres")

    def change(self, value=True):
        self.changed |= value

    def endpoint(self):
        version, cluster = self.admin("SELECT current_setting('server_version_num'), system_identifier FROM pg_control_system()").split("|")
        return int(version) // 10000, cluster

    def preflight(self, *, require_reservation=False):
        major, cluster = self.endpoint()
        require(major == self.settings["pg_major"], "Selected PostgreSQL socket has the wrong server major.")
        require(cluster == self.settings.get("pg_cluster", cluster),
                "Selected PostgreSQL cluster changed after the read-only probe.")
        require(re.fullmatch(r"[0-9]+", cluster), "Unable to identify the PostgreSQL cluster.")
        # Roles have no password. Reject trust for the Roadmapper login/database,
        # including group/regex/include selectors whose match is indeterminate.
        rules = json.loads(self.admin("""SELECT coalesce(json_agg(r), '[]') FROM
            (SELECT database, user_name FROM pg_hba_file_rules WHERE auth_method = 'trust') r"""))
        def could_match(selectors, candidate):
            return any(value in {candidate, "all", "sameuser", "samerole", "samegroup"} or value.startswith(("+", "/", "@"))
                       for value in (selectors or ()))
        require(not any(could_match(rule["database"], DB) and could_match(rule["user_name"], WEB) for rule in rules),
                "A PostgreSQL trust rule can admit the Roadmapper login. Use compatible local peer authentication.")
        # Check the cluster's PostgreSQL administrator before making any changes.
        require(self.admin("SELECT current_user") == "postgres", "Expected local PostgreSQL administrator postgres.")
        marker = self.cfg / "database-id"
        if not exists(marker):
            require(not self.admin(f"""SELECT rolname FROM pg_roles WHERE rolname IN ('{OWNER}', '{WEB}')
                UNION ALL SELECT datname FROM pg_database WHERE datname = '{DB}'"""),
                    "Roadmapper PostgreSQL role or database already exists in this cluster.")
        else:
            require((not require_reservation or (self.cfg / "install.json").is_file())
                    and not self.cfg.is_symlink() and not marker.is_symlink() and marker.is_file() and marker.stat().st_uid == os.geteuid()
                    and marker.stat().st_mode & 0o077 == 0
                    and re.fullmatch(rf"{cluster}:[0-9a-f-]{{36}}", marker.read_text().strip()),
                    "Selected PostgreSQL cluster differs from the original installation.")
        return cluster

    def setup_roles(self):
        cluster = self.preflight()
        marker = self.cfg / "database-id"
        if not exists(marker):
            atomic(marker, f"{cluster}:{uuid.uuid4()}\n".encode())
            self.change()
        identity = marker.read_text().strip()
        present = self.admin(f"""SELECT count(*) FROM pg_authid WHERE rolname IN ('{OWNER}', '{WEB}')""")
        if present == "0":
            # Only the parameters with superuser context require grants (PG16/18).
            grants = self.admin("SELECT string_agg(name, ', ' ORDER BY name) FROM pg_settings WHERE context = 'superuser' "
                                "AND name IN (" + ", ".join(f"'{p}'" for p in PARAMETERS) + ")")
            grant_sql = f'GRANT SET ON PARAMETER {grants} TO {OWNER}, "{WEB}";' if grants else ""
            self.admin(f"""BEGIN;
                CREATE ROLE {OWNER} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
                CREATE ROLE "{WEB}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
                COMMENT ON ROLE {OWNER} IS '{identity}';
                COMMENT ON ROLE "{WEB}" IS '{identity}';
                {grant_sql}
                COMMIT;""")
            self.change()
        self.check_roles(identity)
        db_owner = self.admin(f"SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '{DB}'")
        if not db_owner:
            self.admin(f"CREATE DATABASE {DB} OWNER {OWNER} TEMPLATE template0")
            self.change()
        else:
            require(db_owner == OWNER, "The existing Roadmapper database has an unexpected owner.")

        if self.admin(f"""SELECT datacl IS NOT NULL AND has_database_privilege('{WEB}', oid, 'CONNECT')
            AND NOT EXISTS (SELECT 1 FROM aclexplode(datacl) WHERE grantee = 0)
            FROM pg_database WHERE datname = '{DB}'""") != "t":
            self.admin(f'BEGIN; REVOKE ALL ON DATABASE {DB} FROM PUBLIC; GRANT CONNECT ON DATABASE {DB} TO "{WEB}"; COMMIT;')
            self.change()
        require(self.rows("SELECT current_user", os_user=WEB, role=WEB) == WEB,
                "The roadmapper-web service user cannot authenticate via the selected PostgreSQL socket.")
        unrelated = subprocess.run(self.command(self.bin / "psql", "-XAtqw", "-c", "SELECT 1",
                                                os_user="nobody", role=WEB), capture_output=True, timeout=10)
        require(unrelated.returncode != 0, "An unrelated OS user could connect as roadmapper-web.")
        require(self.rows("SELECT current_user", owner=True) == OWNER, "Migrations must execute as roadmapper_owner.")

    def check_roles(self, identity):
        require(self.admin(f"""SELECT count(*) FROM pg_authid
            WHERE (rolname = '{OWNER}' AND NOT rolcanlogin OR rolname = '{WEB}' AND rolcanlogin)
            AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit)
            AND rolpassword IS NULL AND shobj_description(oid, 'pg_authid') = '{identity}'
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_authid.oid)""") == "2",
                "Existing PostgreSQL roles do not match this installation or its privilege policy.")

    def dump(self, destination, *options):
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as f:
            temp = Path(f.name)
            try:
                subprocess.run(self.command(self.bin / "pg_dump", "--format=custom", *options), stdout=f,
                               check=True, stderr=subprocess.PIPE, timeout=120)
                f.flush()
                os.fsync(f.fileno())
                call(self.bin / "pg_restore", "--list", temp)
                temp.replace(destination)
            finally:
                temp.unlink(missing_ok=True)

    def backup(self):
        backup = self.state / "pre-install.dump"
        if not exists(backup):
            self.dump(backup)
        call(self.bin / "pg_restore", "--list", backup)

    def migration_history(self):
        if self.rows("SELECT to_regclass('public.schema_migrations') IS NOT NULL") == "f":
            return []
        return self.rows("SELECT version || '|' || name FROM public.schema_migrations ORDER BY version").splitlines()

    def check_schema(self, *, allow_empty=False):
        history = self.migration_history()
        if not history and allow_empty:
            require(self.rows("SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace") == "0",
                    "Roadmapper database contains objects without a migration history.")
            return False
        require(history == migration_history(), "Unexpected schema history. Exact schema 061 is required.")
        require(self.rows(f"""SELECT bool_and(pg_get_userbyid(relowner) = '{OWNER}') FROM pg_class
            WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S')""") == "t",
                "Application tables or sequences have an unexpected owner.")
        self.check_migration_acl()
        return True

    def install_preflight(self):
        require(not any(exists(path) for path in (self.cfg / "update-pending.json", self.state / "restore-pending.json")),
                "A pending update or restore requires recovery before installation.")
        self.preflight(require_reservation=True)
        marker = self.cfg / "database-id"
        if not exists(marker):
            return
        roles = self.admin(f"SELECT count(*) FROM pg_roles WHERE rolname IN ('{OWNER}', '{WEB}')")
        if roles != "0":
            self.check_roles(marker.read_text().strip())
        owner = self.admin(f"SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '{DB}'")
        if owner:
            require(owner == OWNER and roles == "2", "The existing Roadmapper database is not owned by this installation.")
            self.check_schema(allow_empty=True)

    def migrate(self):
        check_migrations(self.release / "migrations")
        if not self.check_schema(allow_empty=True):
            self.backup()
            call(*self.command(self.release / "bin/node", self.release / "dist/migrate.js", owner=True))
            self.change()
        self.check_schema()

    def provision(self, entry, *args, data):
        cmd = self.command(self.release / "bin/node", self.release / "dist" / entry, *args, owner=True, private=True)
        env_min = cmd.index("LC_ALL=C") + 1
        cmd.insert(env_min, f"ROADMAP_MIN_PASSWORD_BYTES={self.settings['min_password_bytes']}")
        result = subprocess.run(cmd, input=data, capture_output=True, timeout=30)
        require(result.returncode == 0, f"{entry} failed. Check the input and the effective database role.")
        self.change()

    def provision_operator(self):
        if self.rows("SELECT count(*) FROM public.operator_credentials") == "0":
            self.provision("provision.js", data=read_password(self.settings))

    def check_migration_acl(self):
        expected = [f"{table}::{privilege}" for table, privileges in MIGRATION_TABLE_GRANTS.items()
                    for privilege in privileges]
        expected += ["instance_settings:singleton:SELECT"] + [
            f"instance_settings:{column}:{privilege}"
            for column in ("instance_name", "weekly_reserve_percent")
            for privilege in ("INSERT", "SELECT", "UPDATE")
        ]
        rows = self.rows(f"""WITH restricted AS (
                SELECT oid, relname, relacl FROM pg_class WHERE relnamespace = 'public'::regnamespace
                    AND relname IN ({MIGRATION_ACL_TABLES})
            ), acl AS (
                SELECT relname::text AS relation, '' AS column_name, p.*
                FROM restricted, LATERAL aclexplode(relacl) p
                UNION ALL
                SELECT relname::text, attname::text, p.*
                FROM restricted JOIN pg_attribute ON attrelid = oid
                CROSS JOIN LATERAL aclexplode(attacl) p
                WHERE attnum > 0 AND NOT attisdropped
            )
            SELECT relation || ':' || column_name || ':' || privilege_type ||
                CASE WHEN grantee = 0 OR is_grantable THEN ':unsafe' ELSE '' END
            FROM acl WHERE grantee IN (0, '{WEB}'::regrole)""").splitlines()
        require(sorted(rows) == sorted(expected),
                "Unexpected Roadmapper web privileges on migration-managed schema 061 tables.")

    def grant_web(self):
        self.check_migration_acl()
        missing = self.rows(f"""SELECT NOT has_schema_privilege('{WEB}', 'public', 'USAGE') OR EXISTS (
            SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ({MIGRATION_ACL_TABLES}) AND (
                NOT has_table_privilege('{WEB}', format('public.%I', tablename), 'SELECT')
                OR EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE']) AS p(privilege)
                    WHERE has_table_privilege('{WEB}', format('public.%I', tablename), privilege)
                        <> (tablename NOT IN ('operator_credentials', 'schema_migrations')))
                OR EXISTS (SELECT 1 FROM aclexplode(coalesce((SELECT relacl FROM pg_class
                    WHERE oid = format('public.%I', tablename)::regclass), ARRAY[]::aclitem[])) WHERE grantee = 0)))
            OR EXISTS (SELECT 1 FROM pg_namespace, LATERAL aclexplode(nspacl)
                WHERE nspname = 'public' AND grantee = 0)""")
        if missing == "t":
            self.rows(f"""BEGIN;
                REVOKE ALL ON SCHEMA public FROM PUBLIC;
                GRANT USAGE ON SCHEMA public TO "{WEB}";
                DO $$
                DECLARE app_table text;
                BEGIN
                    FOR app_table IN SELECT tablename FROM pg_tables
                        WHERE schemaname = 'public' AND tablename NOT IN ({MIGRATION_ACL_TABLES})
                    LOOP
                        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', app_table);
                        EXECUTE format('GRANT SELECT ON public.%I TO %I', app_table, '{WEB}');
                        IF app_table IN ('operator_credentials', 'schema_migrations') THEN
                            EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON public.%I FROM %I', app_table, '{WEB}');
                        ELSE
                            EXECUTE format('GRANT INSERT, UPDATE, DELETE ON public.%I TO %I', app_table, '{WEB}');
                        END IF;
                    END LOOP;
                END $$;
                COMMIT;""", owner=True)
            self.change()
        self.rows("BEGIN; SET LOCAL log_error_verbosity = terse; SET LOCAL log_parameter_max_length = 0; "
                  "SET LOCAL log_parameter_max_length_on_error = 0; SELECT count(*) FROM public.schema_migrations; ROLLBACK;",
                  os_user=WEB, role=WEB)

    def agent_id(self):
        return str(uuid.UUID((self.cfg / "agent-id").read_text().strip()))

    def provision_agent(self):
        id_file, token_file = self.cfg / "agent-id", self.cfg / "agent-token"
        if not exists(id_file):
            require(not exists(token_file), "Local agent identity file is missing.")
            atomic(id_file, f"{uuid.uuid4()}\n".encode())
            self.change()
        agent_id = self.agent_id()
        digest = self.rows(f"SELECT encode(token_sha256, 'hex') FROM public.agents WHERE id = '{agent_id}' AND enabled")
        if not exists(token_file):
            require(not digest, "The registered local agent's token file is missing.")
            atomic(token_file, f"{secrets.token_hex(32)}\n".encode())
            self.change()
        token = token_file.read_bytes()
        require(not token_file.is_symlink() and token_file.stat().st_uid == os.geteuid()
                and token_file.stat().st_mode & 0o077 == 0 and re.fullmatch(rb"[a-f0-9]{64}\n", token),
                "The local agent token file has invalid contents or permissions.")
        if not digest:
            self.provision("provision-agent.js", "create", agent_id, "Local Roadmapper Agent", self.settings["hostname"], data=token)
        else:
            require(digest == hashlib.sha256(token.rstrip(b"\n")).hexdigest(), "The local agent registration does not match the stored token.")
        agent = self.cfg / "agent.json"
        expected = json.dumps(local_agent_files(self.settings, agent_id), indent=2).encode() + b"\n"
        if not exists(agent):
            atomic(agent, expected)
            self.change()
        require(not agent.is_symlink() and agent.read_bytes() == expected, f"Unexpected local agent configuration: {agent}")

    def setup(self):
        self.install_preflight()
        self.setup_roles()
        self.migrate()
        self.provision_operator()
        self.grant_web()
        self.provision_agent()
        return self.changed

    def heartbeat(self):
        version = json.loads((self.release / "package.json").read_text())["version"]
        require(re.fullmatch(r"[A-Za-z0-9.+-]+", version), "Invalid release version.")
        return self.rows(f"""SELECT 1 FROM public.agents WHERE id = '{self.agent_id()}' AND enabled
            AND agent_version = '{version}' AND last_seen_at > statement_timestamp() - interval '30 seconds'""",
                         os_user=WEB, role=WEB) == "1"


def select_shared_endpoint(settings, database_class=Database):
    candidates = [PG_ROOT / str(major) / "bin" for major in (18, 16)]
    probe = next((path for path in candidates if os.access(path / "psql", os.X_OK)), None)
    require(probe is not None, "Prepare a PostgreSQL 16 or 18 client to inspect the shared-host Unix socket.")
    major, cluster = database_class(settings, pg_bin=probe).endpoint()
    require(major in (16, 18), f"Selected PostgreSQL endpoint runs unsupported major {major}. Use 16 or 18.")
    expected = settings["pg_major"]
    require(expected is None or expected == major,
            f"Selected PostgreSQL endpoint runs major {major}, but postgresql.major is {expected}.")
    selected = PG_ROOT / str(major) / "bin"
    require(all(os.access(selected / name, os.X_OK) for name in ("psql", "pg_dump", "pg_restore", "pg_isready")),
            f"Prepare the PostgreSQL {major} client tools in {selected}.")
    resolved = dict(settings, pg_major=major, pg_cluster=cluster)
    database_class(resolved, pg_bin=selected).install_preflight()
    return dict(pg_major=major, pg_cluster=cluster)


if __name__ == "__main__":
    try:
        settings = json.load(sys.stdin)
        action = sys.argv[1:]
        db = Database(settings)
        if action == ["select-shared"]:
            print(json.dumps(select_shared_endpoint(settings)))
        elif action == ["preflight"]:
            db.install_preflight()
            print("ok")
        elif action == ["heartbeat"]:
            require(db.heartbeat(), "No recent authenticated heartbeat for the bundled local agent.")
            print("ok")
        else:
            print("changed" if db.setup() else "ok")
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        print(f"Roadmapper PostgreSQL: {error}", file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.strip(), file=sys.stderr)
        sys.exit(1)
