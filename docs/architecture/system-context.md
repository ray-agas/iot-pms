# System context — Access Platform and Bobobox PMS

Decided with the user on 2026-09-26 in the [foundation plan](../plans/iot-pms-platform-foundation-plan.md) (written when the Access Platform was called iot-pms). Current decisions: [`docs/ai-context.md`](../ai-context.md).

## 1. What Access Platform is

The Access Platform is the **device management service** in front of the igloohome API, and a working **showcase of every igloohome device and API** we use. It is the system that knows, for every physical device:

- what it is (lock, keypad, switch/bed lock, Bridge), its health and its events;
- **which cabin** it belongs to;
- which **PINs** exist on it, who created them, and whether they are active, revoked or expired;
- which igloohome **jobs** were sent to it, and their results.

## 2. What Access Platform is not

Reservations, stays, guests, check-in/out, billing, deposits, housekeeping and notifications belong to **Bobobox PMS**, a separate application. Its knowledge base is `Desktop/BOBOBOX/backend/Inter/bobobox-pms-architecture`; the PRD is `knowledge/00-source-of-truth/bobobox-au-guest-journey-prd-v2.md`. Bobobox PMS is a modular monolith with 15 bounded contexts, and DDD is mandatory there.

## 3. How the two relate

```
                  Bobobox PMS (DDD)                      Access Platform                 igloohome
┌─────────────────────────────────────────┐        ┌────────────────────────────┐      ┌─────────────┐
│ C2 Reservation ──▶ C1 Access (core)     │  API   │ devices · cabins           │ REST │ igloohome   │
│                    CredentialSet        │──ACL──▶│ PIN vault · jobs · events  │─────▶│ API + Bridge│
│ C6 Commerce (bed PIN) · C14 Audit       │        │ (the PRD's LOCK PLATFORM)  │◀─────│ webhooks    │
└─────────────────────────────────────────┘        └────────────────────────────┘      └─────────────┘
```

- In Bobobox PMS's context map, **the Access Platform ("LOCK PLATFORM") is upstream of C1 Access, marked "ACL required, tier-0"**. That is the Access Platform.
- Bobobox PMS owns the **meaning** of a credential: `PinIssued → PinActivated → PinRevoked` (FR-501), plus bed-lock PINs (FR-503) and invariants such as "full attribution for every PIN on any lock" (FR-504).
- The Access Platform owns the **device truth**: what is really on each lock, what igloohome answered, what the lock logged.
- Bobobox PMS talks to the Access Platform **through its API only**, behind its own anti-corruption layer. The published API is the contract v1, [`docs/contracts/access-platform-v1.md`](../contracts/access-platform-v1.md), agreed on 2026-09-30.

## 4. Data

- Each system runs **its own Postgres** on Docker (Colima): the Access Platform's on 127.0.0.1:5432 (role `access_platform`, databases `access_platform` and `access_platform_test`), Bobobox PMS's on 127.0.0.1:5433 (since Bobobox four-apps plan P6).
- **No cross-database reads or shared tables.** A fact Bobobox PMS needs from the Access Platform comes through the API.
- PINs are stored in the Access Platform only, encrypted (AES-256-GCM). Plain text is readable by the super-admin role only; every reveal is audited.

## 5. Internal structure

The Access Platform is an integration service (a supporting subdomain from Bobobox PMS's point of view). It keeps its layered structure:

```
igloohome adapter (client, schemas, redaction, errors) → application use cases → storage
```

This is deliberately **not** full DDD. Names that Bobobox PMS's DDD work will settle ("admin" vs "operator", credential vocabulary) are kept as simple labels until then.
