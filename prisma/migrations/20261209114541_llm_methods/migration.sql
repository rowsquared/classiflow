-- CreateEnum
CREATE TYPE "AIMethod" AS ENUM ('engine', 'llm');

-- AlterTable
ALTER TABLE "AIEndpoint" ADD COLUMN     "llmAllowed" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AILabelingJob" ADD COLUMN     "llmBackend" TEXT,
ADD COLUMN     "method" "AIMethod" NOT NULL DEFAULT 'engine',
ADD COLUMN     "providerKeyId" TEXT;

-- AlterTable
ALTER TABLE "SentenceAISuggestion" ADD COLUMN     "method" "AIMethod" NOT NULL DEFAULT 'engine',
ADD COLUMN     "model" TEXT;

-- AlterTable
ALTER TABLE "Taxonomy" ADD COLUMN     "aiSubject" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "aiDefaultMethod" "AIMethod" NOT NULL DEFAULT 'engine',
ADD COLUMN     "aiLLMBackend" TEXT;

-- CreateTable
CREATE TABLE "AIProviderKey" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "credential" TEXT,
    "last4" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "AIProviderKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AIProviderKey_workspaceId_version_key" ON "AIProviderKey"("workspaceId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "AIProviderKey_workspaceId_id_key" ON "AIProviderKey"("workspaceId", "id");

-- AddForeignKey
ALTER TABLE "AILabelingJob" ADD CONSTRAINT "AILabelingJob_workspaceId_providerKeyId_fkey" FOREIGN KEY ("workspaceId", "providerKeyId") REFERENCES "AIProviderKey"("workspaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AIProviderKey" ADD CONSTRAINT "AIProviderKey_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Workspace row security (see 20261021120000_init).
ALTER TABLE "AIProviderKey" ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON "AIProviderKey"
  USING ("workspaceId" = app_current_workspace())
  WITH CHECK ("workspaceId" = app_current_workspace());
