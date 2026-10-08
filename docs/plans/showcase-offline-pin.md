# Showcase: the offline PIN (algoPIN) next to the custom PIN

**Showcase only, on `main`** (built on a branch, merged by the user 2026-10-09; development only). The full plan, rules and evidence
are in the PMS's `docs/plans/showcase-offline-pin.md`; this page is the Access Platform's part. Contract §4.10.

- **Endpoint:** `POST /api/access/v1/credentials/{id}/showcase-offline-pins`, scope `credentials:reveal`
  (`src/server/access-platform/showcase-offline-pins.ts`, route under `src/app/api/access/v1/credentials/[credentialId]/`).
- **Answer:** `{ credentialId, values: [{ accessPoint, pin, effectiveFrom, effectiveUntil }], missing: [{ accessPoint, reason }] }`
  for the access points whose lock has the custom PIN (installed or updating). 404 `SHOWCASE_OFF` unless
  `ACCESS_PLATFORM_ENV=development` and `IGLOOHOME_ENABLE_ALGOPIN=true`; 404 / 409 / 410 like `GET …/secret`.
- **The algoPIN:** hourly, `outwardHours` (start rounds down, end rounds up; `src/lib/algopin-rules.ts`), variance 1 (the next one
  if that value was deleted from the lock before), the credential's label (the booking code) as `accessName`. The same
  safety checks as the worker's offline fallback (`checkAlgoPinIssue`).
- **Nothing kept:** no vault row, no change to the credential, no event; one `algopin_requests` row per call (the actor).
- **Evidence (L3, 2026-10-08, API):** door lock and bed keypad of the bench cabin (now `NAG01-C01`): 9 digits each, different
  values for the same hour, the same value when asked again. Not typed on the locks (no hardware at hand).
- **Removing it:** remove every place listed in `tests/architecture/showcase-offline-pin.test.ts` (marker `SHOWCASE ONLY (offline PIN)`),
  that test, this page, the contract's §4.10 and the `ai-context.md` row. Issued algoPINs end at their own end hour.
