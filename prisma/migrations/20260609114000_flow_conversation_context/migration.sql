-- CreateEnum
CREATE TYPE "ChatContext" AS ENUM ('PRIVATE', 'GROUP');

-- AlterTable
ALTER TABLE "FlowSession" ADD COLUMN "originChatId" TEXT;
ALTER TABLE "FlowSession" ADD COLUMN "originContext" "ChatContext";
ALTER TABLE "FlowSession" ADD COLUMN "conversationChatId" TEXT;
ALTER TABLE "FlowSession" ADD COLUMN "conversationContext" "ChatContext";
