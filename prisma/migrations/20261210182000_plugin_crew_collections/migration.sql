CREATE TABLE "PluginCrewItem" (
  id TEXT PRIMARY KEY, "pluginId" TEXT NOT NULL, "crewId" TEXT NOT NULL, key TEXT NOT NULL, value JSONB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, "sourceBindingId" TEXT NOT NULL, "sourceScopeId" TEXT NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PluginCrewItem_pluginId_crewId_key_key" ON "PluginCrewItem"("pluginId","crewId",key);
CREATE INDEX "PluginCrewItem_pluginId_crewId_id_idx" ON "PluginCrewItem"("pluginId","crewId",id);
CREATE TABLE "PluginCrewReceipt" (
  "itemId" TEXT NOT NULL REFERENCES "PluginCrewItem"(id) ON DELETE CASCADE ON UPDATE CASCADE, "bindingId" TEXT NOT NULL,
  revision INTEGER NOT NULL, status TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("itemId","bindingId")
);

CREATE INDEX "PluginCrewItem_crew_contact_delivery_idx" ON "PluginCrewItem"("crewId",id)
  WHERE NOT deleted AND value->>'kind'='saved-contact' AND value->>'audience'='crew';
