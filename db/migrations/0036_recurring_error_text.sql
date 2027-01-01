-- A failed run used to keep the error's own text. Runs now keep one fixed
-- sentence (#7261); texts we wrote ourselves ("Couldn't auto-issue ...") stay.
UPDATE "invoice_schedule" SET "last_error" = 'Couldn''t generate this invoice. We will try again.' WHERE "last_error" IS NOT NULL AND "last_error" NOT LIKE 'Couldn''t auto-issue%';
