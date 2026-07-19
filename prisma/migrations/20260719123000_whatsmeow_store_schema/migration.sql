CREATE SCHEMA IF NOT EXISTS "whatsmeow";

DO $$
DECLARE
  object_name text;
BEGIN
  FOR object_name IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname LIKE 'whatsmeow\_%' ESCAPE '\'
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I SET SCHEMA whatsmeow', object_name);
  END LOOP;
END $$;
