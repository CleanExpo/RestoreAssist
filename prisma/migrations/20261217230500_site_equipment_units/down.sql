-- Reverse of 20261217230000_site_equipment_units.
--
-- Drops exactly what the forward migration adds: one table (its indexes,
-- foreign keys and row-level security go with it). Nothing that existed before
-- that migration is touched.
--
-- This DISCARDS data: every recorded hire unit (which visit placed and removed
-- it, and when). Export them first if they must be kept.
DROP TABLE IF EXISTS "SiteEquipmentUnit";
