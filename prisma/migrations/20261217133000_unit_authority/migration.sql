-- CreateTable
CREATE TABLE "CrewMembership" (
    "crewId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,

    CONSTRAINT "CrewMembership_pkey" PRIMARY KEY ("crewId","botId")
);

-- CreateTable
CREATE TABLE "UnitAuthority" (
    "unitId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "crewId" TEXT,
    "soloBotId" TEXT,
    "publicName" TEXT,
    "acceptStrangers" BOOLEAN NOT NULL DEFAULT false,
    "defaultProfileId" TEXT NOT NULL,

    CONSTRAINT "UnitAuthority_pkey" PRIMARY KEY ("unitId")
);

-- CreateTable
CREATE TABLE "UnitProfile" (
    "profileId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "importedFrom" TEXT,
    "retired" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "UnitProfile_pkey" PRIMARY KEY ("profileId")
);

-- CreateTable
CREATE TABLE "UnitSpecialist" (
    "unitId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,

    CONSTRAINT "UnitSpecialist_pkey" PRIMARY KEY ("unitId","botId")
);

-- CreateIndex
CREATE INDEX "CrewMembership_botId_idx" ON "CrewMembership"("botId");

-- CreateIndex
CREATE INDEX "UnitAuthority_crewId_idx" ON "UnitAuthority"("crewId");

-- CreateIndex
CREATE INDEX "UnitAuthority_soloBotId_idx" ON "UnitAuthority"("soloBotId");

-- CreateIndex
CREATE INDEX "UnitProfile_importedFrom_idx" ON "UnitProfile"("importedFrom");

-- CreateIndex
CREATE UNIQUE INDEX "UnitProfile_unitId_profileId_key" ON "UnitProfile"("unitId", "profileId");

-- AddForeignKey
ALTER TABLE "CrewMembership" ADD CONSTRAINT "CrewMembership_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAuthority" ADD CONSTRAINT "UnitAuthority_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAuthority" ADD CONSTRAINT "UnitAuthority_soloBotId_fkey" FOREIGN KEY ("soloBotId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAuthority" ADD CONSTRAINT "UnitAuthority_unitId_defaultProfileId_fkey" FOREIGN KEY ("unitId", "defaultProfileId") REFERENCES "UnitProfile"("unitId", "profileId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitProfile" ADD CONSTRAINT "UnitProfile_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Scope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitProfile" ADD CONSTRAINT "UnitProfile_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitSpecialist" ADD CONSTRAINT "UnitSpecialist_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "UnitAuthority"("unitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitSpecialist" ADD CONSTRAINT "UnitSpecialist_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitSpecialist" ADD CONSTRAINT "UnitSpecialist_unitId_profileId_fkey" FOREIGN KEY ("unitId", "profileId") REFERENCES "UnitProfile"("unitId", "profileId") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "UnitAuthority"
 ADD CONSTRAINT "one_responsible_party" CHECK (num_nonnulls("crewId","soloBotId") = 1),
 ADD CONSTRAINT "public_contact_name_required" CHECK (NOT "acceptStrangers" OR nullif(btrim("publicName"), '') IS NOT NULL);
