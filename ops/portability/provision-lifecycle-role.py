#!/usr/bin/env python3
"""Provision and prove the least-privileged WABP lifecycle database login."""

from __future__ import annotations

import argparse
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit


class ProvisionError(RuntimeError):
    pass


def fail(message: str) -> None:
    raise ProvisionError(message)


def read_private(path: Path, label: str) -> str:
    descriptor: int | None = None
    try:
        path_metadata = path.lstat()
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        before = os.fstat(descriptor)
        if (
            before.st_dev != path_metadata.st_dev
            or before.st_ino != path_metadata.st_ino
            or not stat.S_ISREG(before.st_mode)
            or before.st_nlink != 1
            or before.st_uid != 0
            or stat.S_IMODE(before.st_mode) not in (0o400, 0o600)
            or not 1 <= before.st_size <= 16 * 1024
        ):
            fail(f"{label} must be a bounded root-owned mode-0400/0600 regular file")
        chunks: list[bytes] = []
        remaining = 16 * 1024 + 1
        while remaining:
            chunk = os.read(descriptor, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        after = os.fstat(descriptor)
        if (
            len(raw) != before.st_size
            or before.st_dev != after.st_dev
            or before.st_ino != after.st_ino
            or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or before.st_ctime_ns != after.st_ctime_ns
        ):
            fail(f"{label} changed while it was being read")
        try:
            return raw.decode("utf-8").strip()
        except UnicodeDecodeError:
            fail(f"{label} is not UTF-8")
    except OSError as error:
        fail(f"cannot read {label}: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def parse_admin_url(value: str) -> tuple[str, int, str, str, str]:
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError as error:
        fail(f"database admin URL is invalid: {error}")
    if parsed.scheme not in ("postgres", "postgresql"):
        fail("database admin URL must use postgresql")
    if parsed.hostname != "127.0.0.1" or port is None or not 1 <= port <= 65535:
        fail("database admin URL must use an explicit IPv4-loopback port")
    if parsed.path != "/wa_bot" or parsed.fragment:
        fail("database admin URL must target only wa_bot")
    if parsed.query != "sslmode=disable":
        fail("database admin URL must set only sslmode=disable")
    username = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    if username not in ("wa_bot", "postgres") or not password:
        fail("database admin URL must carry the wa_bot or postgres administrator credential")
    return parsed.hostname, port, username, password, "wa_bot"


def pgpass_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace(":", "\\:")


def run_psql(
    connection: tuple[str, int, str, str, str],
    sql: str,
    extra_environment: dict[str, str] | None = None,
) -> str:
    host, port, user, password, database = connection
    descriptor, pgpass_name = tempfile.mkstemp(prefix="wabp-lifecycle-pgpass-")
    pgpass = Path(pgpass_name)
    try:
        os.fchmod(descriptor, 0o600)
        line = ":".join(pgpass_escape(value) for value in (host, str(port), database, user, password)) + "\n"
        os.write(descriptor, line.encode("utf-8"))
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = -1
        environment = {
            "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "LANG": "C.UTF-8",
            "PGPASSFILE": str(pgpass),
            "PGCONNECT_TIMEOUT": "5",
            **(extra_environment or {}),
        }
        completed = subprocess.run(
            [
                "/usr/bin/psql",
                "--no-psqlrc",
                "--set=ON_ERROR_STOP=1",
                "--host", host,
                "--port", str(port),
                "--username", user,
                "--dbname", database,
                "--tuples-only",
                "--no-align",
            ],
            input=sql,
            text=True,
            capture_output=True,
            env=environment,
            check=False,
        )
        if completed.returncode != 0:
            fail("psql lifecycle-role operation failed closed")
        return completed.stdout.strip()
    except OSError as error:
        fail(f"cannot execute psql lifecycle-role operation: {error}")
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        try:
            pgpass.unlink(missing_ok=True)
        except OSError:
            pass


def validate_credential_target(path: Path, content: str) -> bool:
    parent = path.parent
    try:
        metadata = parent.lstat()
    except OSError as error:
        fail(f"cannot inspect lifecycle credential directory: {error}")
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or stat.S_ISLNK(metadata.st_mode)
        or metadata.st_uid != 0
        or metadata.st_mode & 0o022
    ):
        fail("lifecycle credential directory must be owner-controlled by root")
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    except OSError as error:
        fail(f"cannot inspect installed lifecycle database URL: {error}")
    else:
        existing = read_private(path, "installed lifecycle database URL")
        if existing != content:
            fail("installed lifecycle database URL differs; explicit credential rotation is required")
        return True


def install_credential(path: Path, content: str) -> None:
    if validate_credential_target(path, content):
        return
    parent = path.parent
    encoded = f"{content}\n".encode("utf-8")
    temporary = parent / f".lifecycle-database-url.{os.getpid()}.tmp"
    descriptor: int | None = None
    try:
        descriptor = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o400,
        )
        os.write(descriptor, encoded)
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = None
        os.link(temporary, path, follow_symlinks=False)
    except OSError as error:
        fail(f"cannot install lifecycle database URL: {error}")
    finally:
        if descriptor is not None:
            os.close(descriptor)
        temporary.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--admin-url-file",
        type=Path,
        default=Path("/etc/topomare/wabp/secrets/database-admin-url"),
    )
    parser.add_argument(
        "--password-file",
        type=Path,
        default=Path("/etc/topomare/wabp/secrets/lifecycle-database-password"),
    )
    parser.add_argument(
        "--output-url-file",
        type=Path,
        default=Path("/etc/topomare/wabp/secrets/lifecycle-database-url"),
    )
    args = parser.parse_args()
    if os.geteuid() != 0:
        fail("root is required")
    admin = parse_admin_url(read_private(args.admin_url_file, "database admin URL"))
    password = read_private(args.password_file, "lifecycle database password")
    if (
        not 32 <= len(password) <= 256
        or re.search(r"[\x00-\x20\x7f]", password)
    ):
        fail("lifecycle database password must be 32-256 non-whitespace printable characters")
    host, port, _, _, database = admin
    lifecycle_url = (
        "postgresql://wabp_lifecycle_agent:"
        f"{quote(password, safe='')}@{host}:{port}/{database}?sslmode=disable"
    )
    # Refuse an unsafe target or an implicit rotation before changing the
    # database login, so a failed install cannot strand the broker with an old
    # credential and a new password.
    validate_credential_target(args.output_url_file, lifecycle_url)
    # PostgreSQL roles and ACLs are cluster-global state and are intentionally
    # absent from the authoritative pg_dump --no-privileges restore. Recreate
    # and normalize the entire boundary here before installing its credential.
    sql = """DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wabp_lifecycle_broker') THEN
    CREATE ROLE wabp_lifecycle_broker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wabp_lifecycle_agent') THEN
    CREATE ROLE wabp_lifecycle_agent LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;
  END IF;
END
$$;

ALTER ROLE wabp_lifecycle_broker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1;
ALTER ROLE wabp_lifecycle_agent LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;
ALTER ROLE wabp_lifecycle_broker RESET ALL;
ALTER ROLE wabp_lifecycle_agent RESET ALL;
ALTER ROLE wabp_lifecycle_agent SET default_transaction_read_only = on;
ALTER ROLE wabp_lifecycle_agent SET statement_timeout = '5s';
ALTER ROLE wabp_lifecycle_agent SET search_path = pg_catalog, public;

DO $$
DECLARE
  membership record;
BEGIN
  FOR membership IN
    SELECT parent.rolname AS parent_name, member.rolname AS member_name
      FROM pg_auth_members AS link
      JOIN pg_roles AS parent ON parent.oid = link.roleid
      JOIN pg_roles AS member ON member.oid = link.member
     WHERE parent.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
        OR member.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
  LOOP
    EXECUTE format('REVOKE %I FROM %I', membership.parent_name, membership.member_name);
  END LOOP;
END
$$;

REVOKE ALL ON public.wabp_lifecycle_runtime_bindings_v1 FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM wabp_lifecycle_broker;
REVOKE ALL ON SCHEMA public FROM wabp_lifecycle_agent;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM wabp_lifecycle_broker;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM wabp_lifecycle_agent;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM wabp_lifecycle_broker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM wabp_lifecycle_agent;
GRANT USAGE ON SCHEMA public TO wabp_lifecycle_broker;
GRANT SELECT ON public.wabp_lifecycle_runtime_bindings_v1 TO wabp_lifecycle_broker;
-- Optional label source (migration 20261130100000); the broker works without it.
DO $$
BEGIN
  IF to_regclass('public.wabp_lifecycle_planned_recycles_v1') IS NOT NULL THEN
    REVOKE ALL ON public.wabp_lifecycle_planned_recycles_v1 FROM PUBLIC;
    GRANT SELECT ON public.wabp_lifecycle_planned_recycles_v1 TO wabp_lifecycle_broker;
  END IF;
END
$$;
GRANT wabp_lifecycle_broker TO wabp_lifecycle_agent;

SET password_encryption = 'scram-sha-256';
\\getenv lifecycle_password TOPOMARE_LIFECYCLE_PASSWORD
ALTER ROLE wabp_lifecycle_agent PASSWORD :'lifecycle_password';
"""
    run_psql(admin, sql, {"TOPOMARE_LIFECYCLE_PASSWORD": password})
    lifecycle = (host, port, "wabp_lifecycle_agent", password, database)
    proof = run_psql(
        lifecycle,
        """SELECT current_user,
  has_table_privilege(current_user, 'public.wabp_lifecycle_runtime_bindings_v1', 'SELECT'),
  has_schema_privilege(current_user, 'public', 'CREATE'),
  current_setting('default_transaction_read_only'),
  current_setting('statement_timeout'),
  current_setting('search_path'),
  (SELECT role.rolcanlogin
          AND role.rolinherit
          AND NOT role.rolsuper
          AND NOT role.rolcreaterole
          AND NOT role.rolcreatedb
          AND NOT role.rolreplication
          AND NOT role.rolbypassrls
          AND role.rolconnlimit = 4
     FROM pg_roles AS role
    WHERE role.rolname = current_user),
  (SELECT NOT role.rolcanlogin
          AND NOT role.rolinherit
          AND NOT role.rolsuper
          AND NOT role.rolcreaterole
          AND NOT role.rolcreatedb
          AND NOT role.rolreplication
          AND NOT role.rolbypassrls
          AND role.rolconnlimit = -1
     FROM pg_roles AS role
    WHERE role.rolname = 'wabp_lifecycle_broker'),
  (SELECT count(*) = 1
           AND bool_and(parent.rolname = 'wabp_lifecycle_broker'
                        AND member.rolname = current_user
                        AND NOT link.admin_option)
      FROM pg_auth_members AS link
      JOIN pg_roles AS parent ON parent.oid = link.roleid
      JOIN pg_roles AS member ON member.oid = link.member
     WHERE parent.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
        OR member.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')),
  NOT has_table_privilege(
    current_user,
    'public."RuntimeBinding"',
    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
  ),
  NOT EXISTS (
    SELECT 1
      FROM pg_class AS object
      JOIN pg_roles AS owner ON owner.oid = object.relowner
     WHERE owner.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
    UNION ALL
    SELECT 1
      FROM pg_proc AS object
      JOIN pg_roles AS owner ON owner.oid = object.proowner
     WHERE owner.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
  );
""",
    )
    if proof != "wabp_lifecycle_agent|t|f|on|5s|pg_catalog, public|t|t|t|t|t":
        fail("lifecycle database login did not prove its exact read-only privilege boundary")
    install_credential(args.output_url_file, lifecycle_url)
    print('{"role":"wabp_lifecycle_agent","readOnly":true,"viewSelect":true,"rolesRecreated":true}')
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ProvisionError as error:
        print(f"WABP lifecycle role provisioner: {error}", file=sys.stderr)
        raise SystemExit(1)
