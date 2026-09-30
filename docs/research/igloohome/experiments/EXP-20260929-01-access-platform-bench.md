# EXP-20260929-01: Access Platform bench tests (E-X2, E-Access Platform, E-X5 + E-X9)

- **Objective:** answer the bench questions of the parked AU plan (`docs/plans/bobobox-au-access-platform-draft.md` §7).
- **Account / target:** the lab account; Cabin-01 Doorlock through the `bridge` Bridge. The user ran the tests through the iot-pms UI; timings come from `provider_jobs` and the webhooks.
- **Side effects:** test PINs created and deleted on the Doorlock (vault #21–#26). No guest access involved.

## Results

| Test | Evidence | Result |
|---|---|---|
| E-X2 extend = delete + recreate | Jobs #124–#132, #135, #140: job-complete webhook **5–7 s** after the POST (one outlier 35 s, #140) | Each job takes about 6 s on the Bridge, so a back-to-back delete + create is roughly **12–15 s** of no valid PIN. The UI's "starts now" adds 1–2 min (next whole minute + 1) as a UI choice. **Open (E-X2b):** does job 4 accept a start at the current minute, or in the past? |
| E-Access Platform re-send the same custom PIN | Job #131: `406 PIN (••••) is already taken. Please try a different pin` at POST time | igloohome's **cloud** refuses it synchronously; the lock is not asked. Resending cannot prove "installed" (HYP: a job the Bridge never ran may still count as taken). The iot-pms ledger is the source of truth; a new random PIN retries on 406 with a new value |
| E-X5 + E-X9 active count / storage slot | Status jobs: 5 (11:34, 11:35) → **6** (11:36, after #135) → 6 (12:05, 12:07) → **5** (12:08). PIN #25 ended 12:00. Doorlock log **16** (refused) at 12:07:51 with PIN #25's fingerprint | `pinsCurrentActive` follows installs. **An expired custom PIN kept its slot for at least 7 minutes, and freed it right after it was typed and refused** (n = 1, HW + API). HYP: slots are freed lazily (on use), not at the end time |

## Follow-up results (user, 2026-09-29 afternoon)

| Test | Result |
|---|---|
| E-X2b start time | Once the job completes, the PIN is on the lock; it works from the `startDate` sent. So an extend's gap is only the two jobs (about 12–15 s) when the new PIN's start is the current minute |
| E-X9b PIN never typed | Still counted 6 more than 15 min after its end. A **wrong PIN** on the Doorlock then dropped it to 5. **Any activity on the lock makes it recount** (revoked or expired PINs leave then); nothing happens at the end time itself (HW) |
| E-X6 Bridge offline at the end time | The PIN was **refused after its end with the Bridge offline**, and the count dropped. The lock enforces the end on its own (HW) |

**Consequence:** expired PINs do not pile up. The next guest's first entry (or any keypad use) frees them, so **no clean-up delete job is needed** and a normal check-out still costs no job.

## Follow-ups (earlier notes)

- **E-X9b:** let a PIN expire and never type it; read the count after 1 h (the test 6 PIN can serve).
- **E-X2b:** job 4 with a start at the current minute, and with a start 1 min in the past.
- If E-X9b confirms the lazy slot, every stay needs a clean-up delete after its end (off-peak), so a normal check-out costs one job after all.
