-- AlterTable
ALTER TABLE "AssistantModelAccount" ADD COLUMN     "preferBaseModel" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "inventoryCheckedAt" TIMESTAMP(3),
ADD COLUMN     "modelGrades" JSONB,
ADD COLUMN     "modelInventory" JSONB;
