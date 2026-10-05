# EXP-20260930-01: Access Platform v1 on the real locks (plan step 11)

- **Status:** PAUSED 2026-09-30 19:58Z. B1–B5 and B8 done (B4 and B5 through the API only); B6 and B7 wait until someone is at the hardware (backlog: `docs/plans/access-platform-implementation-plan.md` §10). Started 2026-09-30 09:42Z. Expected results were written before the run (CLAUDE.md §6); "Actual" is filled in during it. Target confirmed by the user: "yes it's a test device … development, i hold the hardware itself, not attached to the door".
- **Objective:** the Access Platform v1 worker (`bun run worker`) on real hardware: write, extend and revoke PINs, the offline PIN, lock-log uses, and link changes, as the contract says ([`docs/contracts/access-platform-v1.md`](../../../contracts/access-platform-v1.md)).
- **Account:** the igloohome account in iot-pms `.env` (API trial). `IGLOOHOME_ENABLE_PIN_JOBS=true`, `IGLOOHOME_ENABLE_ALGOPIN=true`.
- **Target (to be confirmed by the user before any job):** Cabin-01 only, Access Platform name `SYD01-C01`, time zone `Australia/Sydney`.
  - Door lock `IGB4••••••d0` (Doorlock): PINs written and deleted (jobs 4/5); an algoPIN in B6.
  - Keypad `EK2X••••••81` (Keypad-Bedlock): PINs written and deleted (jobs 4/5).
  - Switch `SW1X••••••30` (switch-bedlock): nothing is sent to it; the keypad opens it.
  - Bridge `EB1X••••••32` (bridge): carries the jobs; unplugged and replugged by the user in B5–B7.
- **Not touched:** Cabin-Testing (`bridge-lab`, `darderdoor`): it has no Access Platform name, so the worker has nothing for it. Lock and unlock job types are unreachable for the worker (it can only send jobs 4 and 5).
- **Preconditions (checked 2026-09-30 09:36Z):**
  - igloohome webhooks are reaching iot-pms (the newest lock log 09:19Z).
  - 0 Access Platform credentials.
  - Bobobox AU is **not** running against the real Access Platform during the bench, so the bench credentials are the only ones.
- **How:**
  - Claude runs `bun run worker` (logs to the scratchpad) and `bun run access:bench …` on the user's word.
  - The user types PINs at the locks, unplugs and replugs the Bridge, and says what the lock did (green = opened, red = refused).
  - The PIN is read by the user in iot-pms → Access → PIN vault → Reveal, and never written into chat or this record.
  - Evidence: `bun run access:bench status|jobs` output (job ids, times, results), the Access Platform events, and the user's observation (HW).
- **Pacing:** at most 2 job starts per Bridge per minute (the guard), so a step with the bed takes 1–2 minutes.

## Steps

| # | Action | Expected (before the run) | Actual | Evidence |
|---|---|---|---|---|
| B1 | `issue 3 15`: door, starting in 3 min, 15 min long | The worker sends job 4 to the door within a few seconds; the type-3 webhook gives result 0 within about 40 s; `credential.installed` (standard). Typed **before** the start: refused. Typed **after** the start: opens. | **As expected.** Issued 09:42:24.33Z; job #193 sent 09:42:24.48Z (0.15 s); result 0 at 09:42:41Z (17 s); `credential.installed` 09:42:41.9Z. Typed twice before 09:46Z: refused (lock log 16 at 09:44:23Z). Typed at 09:46:22Z: opened (log 19). | API (job #193, webhook, events #1) + HW (user) |
| B8 | Type the PIN at the door once it opens (with B1) | `credential.used { accessPoint: door, firstUse: true, verified: false }` once the lock-log webhook arrives; note the delay from the entry to the event | **As expected.** Entry 09:46:22Z (lock time); lock-log webhook received 09:47:09.5Z (47 s); `credential.used { door, firstUse: true, verified: false }` 09:47:12.4Z (3 s later, the reader's 2 s lag + one tick). About 50 s from entry to event. | API (webhook 673, event #4) + HW |
| B2 | `bed <id>` | Job 4 to the keypad with the **same** value, within the Bridge's pace; `credential.installed { bed }`. The same PIN on the keypad opens the switch; `credential.used { bed }` | **As expected.** Bed job #194 sent 09:48:02.6Z, result 0 at 09:48:07.1Z (4.5 s); `credential.installed { bed }` 09:48:08Z. The same value on the keypad opened the switch (user). Uses at 09:52:12Z and 09:52:19Z became `credential.used { bed }` (first `firstUse: true`) about 8 s later. | API (job #194, events #5–#7) + HW (user) |
| B3 | `extend <id> 5` | Door: job 5 then job 4 (same value), then bed: job 5 then job 4 in the next minute; `credential.window_changed` once. The door's gap between delete and rewrite is about 12–15 s (EXP-20260929-01); the PIN works again after it | **As expected.** Door: delete #195 result 0 at 09:53:43.98Z, rewrite #196 result 0 at 09:53:55.27Z: **a gap of about 11 s** (a little under EXP-20260929-01's 12–15 s). Bed: delete #197 started 09:54:37.5Z, 60.6 s after #195 (the 2-per-minute guard), rewrite #198 result 0 at 09:54:49.6Z. `credential.window_changed` once (09:54:50.5Z, until 10:06Z). Uses after the old end (10:01Z): door 10:01:05Z, 10:02:12Z, 10:03:29Z, 10:05:21Z; bed 10:01:25Z, so the new end holds on both. | API (jobs #195–#198, events #8–#13) + HW (user) |
| B4 | `revoke <id> now` | Job 5 on the door, then on the keypad; `credential.revoked { how: removed }`. Typing afterwards: refused on both | **As expected, API only** (2026-09-30 19:48Z; the user did not have the hardware at hand, the Bridge and locks were online). A new door + bed credential (the first B4 credential had already ended, unrevoked): installed by #203/#204 (result 0 in 7 s and 6 s). `revoke now` at 19:49:59Z, before its start: door delete #205 result 0 at 19:50:05.1Z, keypad delete #206 result 0 at 19:50:12.8Z; `credential.revoked { how: removed }` 19:50:13Z, 13 s after the call. **Not observed:** typing the PIN afterwards (no one at the locks). The lock's own delete result 0 on both is the evidence that the value is gone. | API (jobs #203–#206, events #16–#18) |
| B5 | New `issue 1 10`, installed; `revoke <id> at_end`; **unplug the Bridge**; type after the end | No job for the revoke; at the end `credential.revoked { how: end_enforced_by_lock }`; typed after the end with the Bridge unplugged: refused (HW E-X6) | **Partly, API only** (no one to unplug the Bridge). `issue 1 5` door: #207 result 0 in 5 s. `revoke at_end`: HTTP 202, status stays `installed`; **no lock job** afterwards. At the end (19:57:00Z) `credential.revoked { how: end_enforced_by_lock }` at 19:57:00.7Z. **Not run:** the Bridge unplugged and typing after the end; that the lock enforces the end offline is HW from E-X6. | API (job #207, events #19–#20) |
| B7 | Unplug the Bridge (B5), later replug it | `cabin.connectivity_changed` offline once a job is refused (406) or a signal says so, online on the next lock log or connection event; note both delays (contract §6 limit) | **Not run: backlog.** Needs the Bridge unplugged and replugged by someone at the hardware. |  |
| B6 | Bridge unplugged; `issue <to the next whole hour> 90` so that 30 min before the start is now | The standard write is refused (406) and retried; at 30 min before the start an **hourly algoPIN** from the whole hour: `credential.installed { method: offline }`, rounded inward. Typed after its start with the Bridge still unplugged: opens | **Not run: backlog.** Needs the Bridge unplugged, from about hh:25–hh:30, in its own session. |  |

## Observations during the run
- **A 1.7-second Bridge blip (09:47:07Z), not caused by the user:** igloohome's connection events said offline, then online 1.7 s later (`link_report`). Access Platform reported both (`cabin.connectivity_changed` offline → online, events #2–#3). That is correct by the contract, but Bobobox AU would send an ops alert for a 2-second blip. **Follow-up (INF):** hold an "offline" for about a minute before reporting it, and drop it if "online" comes back first.

- **The first B4 credential ended unrevoked (INF, not a defect):** the run paused between its install and the revoke, so it ran to its end at 10:22Z. The lock ends it there by itself; Access Platform still said `installed` until a revoke. That is by the contract (§4.8: nothing changes without a revoke), but AU always sends one at check-out.

## Cleanup (2026-09-30 19:57Z)
- The two ended, unrevoked bench credentials (B1–B3, the first B4) were closed with `revoke at_end`: `credential.revoked { end_enforced_by_lock }` at once (events #21–#22), no lock job. All four bench credentials are revoked.
- The worker was stopped. The iot-pms dev server keeps running (the user uses it).

## Notes for the run
- B6 needs the clock between about hh:25 and hh:30, so that the whole hour is about 30 minutes away. It runs last, in its own session.
- If a step does not go as expected, it stops there. We look at `jobs`/`status` and the worker log before anything else.
- Cleanup after the run: every bench credential revoked or ended. B6's algoPIN is left to expire (deleting it needs the Bridge back, and a deleted algoPIN is dead on that lock, K8). Then the worker is stopped.
