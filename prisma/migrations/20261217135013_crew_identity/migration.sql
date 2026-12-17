-- CreateTable
CREATE TABLE "CrewIdentity" (
    "id" TEXT NOT NULL,

    CONSTRAINT "CrewIdentity_pkey" PRIMARY KEY ("id")
);

INSERT INTO "CrewIdentity" ("id")
SELECT "crewId" FROM "CrewMembership"
UNION SELECT "crewId" FROM "UnitAuthority" WHERE "crewId" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "CrewMembership" ADD CONSTRAINT "CrewMembership_crewId_fkey" FOREIGN KEY ("crewId") REFERENCES "CrewIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAuthority" ADD CONSTRAINT "UnitAuthority_crewId_fkey" FOREIGN KEY ("crewId") REFERENCES "CrewIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
