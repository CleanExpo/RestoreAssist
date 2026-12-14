-- Synthetic rows for the restore rehearsal. Invented names and addresses only:
-- nothing here is, or was copied from, a real customer. Every key table in
-- scripts/ops/lib/restore-tables.txt gets at least one row, except
-- ProgressTransition and ProgressAttestation (their required columns pull in
-- several parent tables; they are counted at zero on both sides, which proves
-- the tables restore but not that rows in them do).
-- Ids are fixed text because Prisma generates them in the client, not the database.

INSERT INTO "User" (id, email, name, "updatedAt") VALUES
  ('rehearsal-user-1', 'owner@rehearsal.invalid', 'Rehearsal Owner', now()),
  ('rehearsal-user-2', 'tech@rehearsal.invalid', 'Rehearsal Technician', now());

INSERT INTO "Organization" (id, name, "ownerId", "updatedAt") VALUES
  ('rehearsal-org-1', 'Rehearsal Restoration Pty Ltd', 'rehearsal-user-1', now());

INSERT INTO "Client" (id, name, email, "userId", "updatedAt") VALUES
  ('rehearsal-client-1', 'Sample Client One', 'client1@rehearsal.invalid', 'rehearsal-user-1', now()),
  ('rehearsal-client-2', 'Sample Client Two', 'client2@rehearsal.invalid', 'rehearsal-user-1', now());

INSERT INTO "Inspection" (id, "inspectionNumber", "propertyAddress", "propertyPostcode", "userId", "updatedAt") VALUES
  ('rehearsal-insp-1', 'REH-0001', '1 Example Street, Exampleville', '4000', 'rehearsal-user-1', now()),
  ('rehearsal-insp-2', 'REH-0002', '2 Example Street, Exampleville', '4000', 'rehearsal-user-1', now()),
  ('rehearsal-insp-3', 'REH-0003', '3 Example Street, Exampleville', '2000', 'rehearsal-user-2', now());

INSERT INTO "Report" (id, title, "clientName", "propertyAddress", "hazardType", "insuranceType", "userId", "updatedAt") VALUES
  ('rehearsal-report-1', 'Rehearsal report one', 'Sample Client One', '1 Example Street, Exampleville', 'Water', 'Building', 'rehearsal-user-1', now()),
  ('rehearsal-report-2', 'Rehearsal report two', 'Sample Client Two', '2 Example Street, Exampleville', 'Fire', 'Contents', 'rehearsal-user-1', now());

INSERT INTO "Invoice" (id, "invoiceNumber", "dueDate", "customerName", "customerEmail", "subtotalExGST", "gstAmount", "totalIncGST", "amountDue", "userId", "updatedAt") VALUES
  ('rehearsal-inv-1', 'INV-REH-1', now() + interval '14 days', 'Sample Client One', 'client1@rehearsal.invalid', 10000, 1000, 11000, 11000, 'rehearsal-user-1', now()),
  ('rehearsal-inv-2', 'INV-REH-2', now() + interval '14 days', 'Sample Client Two', 'client2@rehearsal.invalid', 20000, 2000, 22000, 22000, 'rehearsal-user-1', now());

INSERT INTO "AuditLog" (id, "inspectionId", action, "userId") VALUES
  ('rehearsal-audit-1', 'rehearsal-insp-1', 'REHEARSAL_CREATE', 'rehearsal-user-1'),
  ('rehearsal-audit-2', 'rehearsal-insp-1', 'REHEARSAL_UPDATE', 'rehearsal-user-1'),
  ('rehearsal-audit-3', 'rehearsal-insp-2', 'REHEARSAL_CREATE', 'rehearsal-user-1');

INSERT INTO "CronJobRun" (id, "jobName", status) VALUES
  ('rehearsal-cron-1', 'rehearsal-job', 'completed'),
  ('rehearsal-cron-2', 'rehearsal-job', 'failed');
