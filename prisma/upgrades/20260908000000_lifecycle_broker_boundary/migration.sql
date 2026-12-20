DO $$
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

CREATE OR REPLACE VIEW public.wabp_lifecycle_runtime_bindings_v1
WITH (security_barrier = true)
AS
SELECT
  binding.id AS runtime_binding_id,
  binding."envFile" AS env_file
FROM public."RuntimeBinding" AS binding
WHERE binding.id ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'
  AND binding."envFile" ~ '^\.env\.bot-[a-z0-9][a-z0-9_.-]{0,127}$';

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
GRANT wabp_lifecycle_broker TO wabp_lifecycle_agent;
