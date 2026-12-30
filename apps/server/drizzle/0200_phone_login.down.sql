DO $$
BEGIN
 IF EXISTS (SELECT FROM identity.phone_bindings) THEN
   RAISE EXCEPTION 'Cannot roll back bound phone numbers without the corresponding backup';
 END IF;
END $$;
--> statement-breakpoint
DROP TABLE identity.phone_challenges;
--> statement-breakpoint
DROP TABLE identity.phone_bindings;
