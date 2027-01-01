-- Voice & SMS add-on: a workspace can store its own Twilio account in
-- "ProviderConnection" (encrypted, like its ElevenLabs and AI keys).
--
-- Additive only: one new value on the "AiProvider" enum. No row, column or
-- other type changes. Nothing sends a message because of it.
--
-- OWNER-GATED (RULES.md 29): apply this before the code that saves a Twilio
-- connection is merged; until then, saving Twilio details fails with a
-- database error and nothing else is affected.
--
-- Not reversible in place: PostgreSQL cannot drop an enum value. down.sql
-- explains the manual route if it is ever needed.
--
-- ALTER TYPE ... ADD VALUE takes a brief lock on the type only.

SET lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "AiProvider" ADD VALUE 'TWILIO';
