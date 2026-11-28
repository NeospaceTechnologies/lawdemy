-- AlterTable
ALTER TABLE "InstructorProfile" ADD COLUMN     "isLawyer" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "LearnerProfile" ADD COLUMN     "occupation" TEXT;

-- CreateTable
CREATE TABLE "LessonResource" (
    "lessonId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "LessonResource_pkey" PRIMARY KEY ("lessonId","assetId")
);

-- CreateIndex
CREATE INDEX "LessonResource_assetId_idx" ON "LessonResource"("assetId");

-- AddForeignKey
ALTER TABLE "LessonResource" ADD CONSTRAINT "LessonResource_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LessonResource" ADD CONSTRAINT "LessonResource_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "MediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
