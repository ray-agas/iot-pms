-- L2 of the language plan: the cabin's optional link to an igloohome property says so ("vendor property").
ALTER TABLE "spaces" RENAME COLUMN "property_id" TO "vendor_property_id";
