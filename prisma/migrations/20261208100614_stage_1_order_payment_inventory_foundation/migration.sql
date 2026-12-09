-- CreateEnum
CREATE TYPE "IdempotencyScope" AS ENUM ('ORDER_CREATE', 'PAYMENT_SUBMISSION');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- DropIndex
DROP INDEX "Payment_orderId_idx";

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "paymentSubmissionDeadline" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Order_source_status_paymentSubmissionDeadline_idx" ON "Order"("source", "status", "paymentSubmissionDeadline");

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "image" TEXT,
ADD COLUMN     "imagePublicId" TEXT,
ADD COLUMN     "voidReason" VARCHAR(500),
ADD COLUMN     "voidedAt" TIMESTAMP(3),
ADD COLUMN     "voidedById" INTEGER,
ALTER COLUMN "amount" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "image" TEXT,
ADD COLUMN     "imagePublicId" TEXT,
ADD COLUMN     "voidReason" VARCHAR(500),
ADD COLUMN     "voidedAt" TIMESTAMP(3),
ADD COLUMN     "voidedById" INTEGER;

-- CreateTable
CREATE TABLE "IdempotencyKey" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(255) NOT NULL,
    "scope" "IdempotencyScope" NOT NULL,
    "userId" INTEGER,
    "requestHash" VARCHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "resourceType" VARCHAR(100),
    "resourceId" INTEGER,
    "resourceCode" VARCHAR(255),
    "responseJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IdempotencyKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IdempotencyKey_userId_scope_idx" ON "IdempotencyKey"("userId", "scope");

-- CreateIndex
CREATE INDEX "IdempotencyKey_status_createdAt_idx" ON "IdempotencyKey"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyKey_scope_key_key" ON "IdempotencyKey"("scope", "key");

-- CreateIndex
CREATE INDEX "Payment_orderId_status_deletedAt_createdAt_idx" ON "Payment"("orderId", "status", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_voidedById_idx" ON "Payment"("voidedById");

-- CreateIndex
CREATE INDEX "Refund_orderId_status_deletedAt_createdAt_idx" ON "Refund"("orderId", "status", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Refund_voidedById_idx" ON "Refund"("voidedById");

-- CreateIndex
CREATE INDEX "Reservation_orderId_status_idx" ON "Reservation"("orderId", "status");

-- CreateIndex
CREATE INDEX "Reservation_productVariantId_status_idx" ON "Reservation"("productVariantId", "status");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdempotencyKey" ADD CONSTRAINT "IdempotencyKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
