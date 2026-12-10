BEGIN;
SET LOCAL lock_timeout = '5s';

-- A conflict or zero-row delete changes no route inputs. Statement-level triggers
-- still fire for those writes, invalidating otherwise current route proof.
DROP TRIGGER companion_route_membership ON "WhatsmeowCompanion";
CREATE TRIGGER companion_route_membership AFTER INSERT OR DELETE ON "WhatsmeowCompanion"
FOR EACH ROW EXECUTE FUNCTION wabp_companion_routes_changed();

DROP TRIGGER companion_workspace_membership ON "WhatsAppSession";
CREATE TRIGGER companion_workspace_membership AFTER INSERT OR DELETE ON "WhatsAppSession"
FOR EACH ROW EXECUTE FUNCTION wabp_companion_routes_changed();

DROP TRIGGER companion_runtime_membership ON "RuntimeBinding";
CREATE TRIGGER companion_runtime_membership AFTER INSERT OR DELETE ON "RuntimeBinding"
FOR EACH ROW EXECUTE FUNCTION wabp_companion_routes_changed();

COMMIT;
