-- Meet your technician. Two new tables only. Apply before deploying the feature.
SET lock_timeout = '5s';

CREATE TABLE "TechnicianPublicProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "yearsInTrade" INTEGER CHECK ("yearsInTrade" IS NULL OR "yearsInTrade" BETWEEN 0 AND 70),
    "certificationsText" TEXT,
    "specialitiesText" TEXT,
    "bioDraft" TEXT,
    "bioApproved" TEXT,
    "bioApprovedAt" TIMESTAMP(3),
    "photoPendingUrl" TEXT,
    "photoApprovedUrl" TEXT,
    "photoApprovedAt" TIMESTAMP(3),
    "photoApprovedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TechnicianPublicProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MeetTechnicianLink" (
    "id" TEXT NOT NULL,
    "inspectionId" TEXT NOT NULL,
    "technicianUserId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MeetTechnicianLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TechnicianPublicProfile_userId_key" ON "TechnicianPublicProfile"("userId");
CREATE INDEX "TechnicianPublicProfile_photoApprovedById_idx" ON "TechnicianPublicProfile"("photoApprovedById");
CREATE UNIQUE INDEX "MeetTechnicianLink_tokenHash_key" ON "MeetTechnicianLink"("tokenHash");
CREATE INDEX "MeetTechnicianLink_inspectionId_idx" ON "MeetTechnicianLink"("inspectionId");
CREATE INDEX "MeetTechnicianLink_technicianUserId_idx" ON "MeetTechnicianLink"("technicianUserId");
CREATE INDEX "MeetTechnicianLink_createdByUserId_idx" ON "MeetTechnicianLink"("createdByUserId");

ALTER TABLE "TechnicianPublicProfile" ADD CONSTRAINT "TechnicianPublicProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TechnicianPublicProfile" ADD CONSTRAINT "TechnicianPublicProfile_photoApprovedById_fkey" FOREIGN KEY ("photoApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MeetTechnicianLink" ADD CONSTRAINT "MeetTechnicianLink_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "Inspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MeetTechnicianLink" ADD CONSTRAINT "MeetTechnicianLink_technicianUserId_fkey" FOREIGN KEY ("technicianUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MeetTechnicianLink" ADD CONSTRAINT "MeetTechnicianLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "TechnicianPublicProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MeetTechnicianLink" ENABLE ROW LEVEL SECURITY;
