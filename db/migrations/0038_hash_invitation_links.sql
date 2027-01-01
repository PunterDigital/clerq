-- Invitation links: keep only the SHA-256 of the token (#7233). Links that were
-- sent before keep working, because the app hashes what is in the link.
UPDATE "business_invitation" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
