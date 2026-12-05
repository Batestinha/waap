-- AlterTable
ALTER TABLE "WhatsAppAccount" ADD COLUMN     "appTypeVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedAppPhone" TEXT,
ADD COLUMN     "verifiedAppType" TEXT;

-- CreateTable
CREATE TABLE "WhatsAppCloudWindow" (
    "runtimeBindingId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "recipientHash" TEXT NOT NULL,
    "serviceUntil" TIMESTAMP(3),
    "freeUntil" TIMESTAMP(3),

    CONSTRAINT "WhatsAppCloudWindow_pkey" PRIMARY KEY ("runtimeBindingId","phoneNumberId","wabaId","recipientHash")
);

-- CreateTable
CREATE TABLE "WhatsAppCloudBinding" (
    "runtimeBindingId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "displayPhone" TEXT NOT NULL,
    "encryptedBinding" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "credentialsCheckedAt" TIMESTAMP(3) NOT NULL,
    "webhookVerifiedAt" TIMESTAMP(3),
    "signedEventAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppCloudBinding_pkey" PRIMARY KEY ("runtimeBindingId")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppCloudBinding_phoneNumberId_key" ON "WhatsAppCloudBinding"("phoneNumberId");

-- AddForeignKey
ALTER TABLE "WhatsAppCloudWindow" ADD CONSTRAINT "WhatsAppCloudWindow_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppCloudBinding" ADD CONSTRAINT "WhatsAppCloudBinding_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

