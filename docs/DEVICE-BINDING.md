# Device binding: one employee = one approved device

Hadir binds every employee to **one approved device**, identified by an ECDSA P-256 key pair. The private key is generated inside the phone's keystore and never leaves it. Every attendance request is signed with that key.

- **First device:** approved automatically, with no Admin task.
- **Any later device:** needs an Admin to approve a replacement request.

The spec asked for MongoDB/Mongoose, but Hadir runs on **Postgres** (Neon in production, PGlite locally and in tests). The design maps directly onto Postgres tables, a partial unique index and row-locking transactions. It provides the same guarantees, and it doesn't need the reservation workaround that a MongoDB deployment without transactions would need.

## 1. Policy

| Scenario | What happens |
|---|---|
| **A. First device** | The phone generates a key pair and registers the public key, proving possession by signing a challenge. The server approves it automatically, in one transaction (`registration_type = first_device_automatic`, audit `device.first_registration_auto_approved`). No replacement request is created and no alert is raised. |
| **B. Same device again** | Signature matches → login and attendance work. Re-registering returns the existing record (no duplicates). |
| **C. Another device** | Login still works, so the employee can see their history and ask for a replacement. Attendance is refused (`device_not_approved` / `device_signature_required`), the message says the account is linked to another phone, and the app offers **Request device replacement**. The attempt is recorded in the audit log (`device.unauthorized_login`, `device.authentication_failed`). |
| **D. Replacement** | The new phone signs a replacement request with a reason. The request is stored as `pending`, and Admins get a `device_replacement_requested` security alert. The old phone keeps working until an Admin decides. **Approve** runs atomically: old device → `replaced` (`replaced_by_device_id` set), its sessions and unused challenges are revoked, the new device → `approved` (`admin_approved_replacement`, `approved_by` = the Admin), and `users.active_device_key_id` is updated. **Reject** keeps the old device and marks the request and the new device `rejected`, with the Admin and the reason recorded. |
| **Lost or stolen phone** | An Admin clicks **Remove device**: it is revoked, its sessions are signed out and its challenges are invalidated at once. The next phone does **not** auto-approve. It must go through a replacement request. |

Automatic approval is refused if:
- the employee has (or ever had) an approved device
- a replacement request is pending
- the account is deactivated or locked
- the same key is registered to another account
- a concurrent registration won the race

## 2. Database (migration 2 in `server/db.ts`)

- **`employee_devices`**
  - Columns: `id`, `user_id`, `device_id` (unique, base64url SHA-256 of the public key SPKI), `public_key` (base64 SPKI), `key_algorithm` (`ES256`), `platform` (`android`/`ios`/`web`), `device_model`, `os_version`, `app_version`, `hardware_backed`, `attestation_status`, `status` (`approved`/`pending`/`rejected`/`revoked`/`replaced`), `registration_type` (`first_device_automatic`/`admin_approved_replacement`), `registered_at`, `approved_at`, `approved_by`, `revoked_at`, `revoked_by`, `revoke_reason`, `replaced_by_device_id`, `replacement_reason`, `last_authenticated_at`.
  - **`one_approved_device_per_user`**: a unique index on `user_id WHERE status = 'approved'`. The database itself makes two approved devices per employee impossible.
  - An index on `(user_id, status)`.
- **`device_challenges`**
  - Columns: `nonce_hash` (SHA-256 only; the raw challenge is never stored), `user_id`, `device_key_id`, `purpose` (`request`/`register`/`replace`), `expires_at` (60 s), `used_at`.
  - Consumed with a conditional `UPDATE … WHERE used_at IS NULL`, so a challenge works once even under concurrency.
  - Expired rows are purged by the daily job.
- **`device_replacement_requests`**
  - Columns: `new_device_key_id`, `old_device_key_id`, `reason`, `status`, `decided_by`, `decided_at`, `decision_reason`.
  - A unique index allows only one pending request per employee.
- **`users.active_device_key_id`**: the employee's current approved device.
- **`sessions.device_key_id`**: the key a session has *proven* it holds. On approval, every session except the new key's is signed out.
- **`scan_sessions.device_key_id`**: the selfie step must be signed by the same device that started the scan.
- No private keys are stored anywhere on the server.

**Concurrency.** Every registration, request, approval, rejection and revocation runs in a transaction that first locks the employee's row (`SELECT … FOR UPDATE`). Status changes are conditional (`WHERE status = 'pending'`). The partial unique index is the final backstop: a losing concurrent insert gets a unique violation and is reported as `device_already_registered`.

## 3. Signature scheme

The device signs this UTF-8 string (fields separated by `\n`, fixed order; no field can contain a newline):

```
HADIR-DEVICE-SIG-V1
POST
/api/scan/start
<employee id>
<device id>
<challenge>
<timestamp ms>
<hex SHA-256 of the exact request body bytes>
```

Headers sent: `X-Device-Id`, `X-Device-Challenge`, `X-Device-Timestamp`, `X-Device-Signature` (base64; DER from Android/iOS, raw r‖s from WebCrypto, both accepted).

The server rebuilds the string from the **real** request: its own method and path, the employee id **from the session** (never from the client), and the hash of the raw body bytes it received. It then checks, in order:
1. the challenge exists and belongs to this employee, purpose and device
2. it is unused
3. it is unexpired
4. the timestamp is within ±5 minutes
5. the ECDSA signature verifies against the stored public key
6. the challenge is consumed atomically

Each failure has its own error code and audit entry: `device_challenge_invalid`, `device_challenge_replayed` (`device.replay_attack_detected`), `device_challenge_expired`, `device_clock_skew`, `device_signature_invalid` (`device.invalid_signature`).

## 4. Endpoints

**Employees** (role `employee`):

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/devices/me` | This device's state: `unregistered`, `approved`, `other_device`, `pending`, `rejected` (+ reason), `revoked`, `no_active_device`. Send `X-Device-Id`. |
| POST | `/api/devices/challenge` | `{purpose: 'request' \| 'register' \| 'replace'}`. `request` needs the approved device's `X-Device-Id`. Rate limited to 60 per minute. |
| POST | `/api/devices/register-first` | Signed with the new key (purpose `register`). Body: `publicKey`, `platform`, `deviceModel`, `osVersion`, `appVersion`, `hardwareBacked`. Rate limited to 10 per hour. |
| POST | `/api/devices/replacement-request` | Signed with the new key (purpose `replace`). Same body plus `reason`. Rate limited to 5 per hour. |

**Protected attendance endpoints** (signed with purpose `request`): `POST /api/scan/start`, `POST /api/scan/:id/selfie` and `POST /api/scan/:id/exception`. `scan/start` returns `deviceChallenge` for the next step, which saves a round trip.

**Admins** (Admin or Super Admin; only employee accounts, never their own):

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/admin/device-requests?status=pending\|approved\|rejected\|all` | Replacement queue with the employee, department, old and new device and reason. |
| POST | `/api/admin/device-requests/:id/approve` | `{reason?}`. Runs as one transaction. |
| POST | `/api/admin/device-requests/:id/reject` | `{reason}` (required). |
| GET | `/api/admin/device-keys?status=active\|all` | All registered devices. |
| GET | `/api/admin/device-keys/user/:id` | One employee's device history, requests and failed device checks. |
| POST | `/api/admin/device-keys/:id/revoke` | `{reason}`. Emergency removal of a lost or stolen phone. |

These paths differ from the suggested `/api/admin/devices/:id/...` because `/api/admin/devices/:id/:action` already exists for the older browser-credential devices.

**Audit actions** use the codebase's dotted style:

| Audit action | Spec name |
|---|---|
| `device.first_registration_auto_approved` | DEVICE_FIRST_REGISTRATION_AUTO_APPROVED |
| `device.registration_blocked` | DEVICE_REGISTRATION_BLOCKED |
| `device.authentication_success` | DEVICE_AUTHENTICATION_SUCCESS |
| `device.authentication_failed` | DEVICE_AUTHENTICATION_FAILED |
| `device.unauthorized_login` | UNAUTHORIZED_DEVICE_LOGIN |
| `device.replacement_requested` | DEVICE_REPLACEMENT_REQUESTED |
| `device.replacement_approved` | DEVICE_REPLACEMENT_APPROVED |
| `device.replacement_rejected` | DEVICE_REPLACEMENT_REJECTED |
| `device.revoked` | DEVICE_REVOKED |
| `device.replay_attack_detected` | DEVICE_REPLAY_ATTACK_DETECTED |
| `device.invalid_signature` | INVALID_DEVICE_SIGNATURE |

Each entry has the employee id, device id where known, a timestamp, the Admin id for Admin actions, a `correlationId` (Vercel's `x-vercel-id` when present) and the failure reason. Keys, secrets and selfies are never logged.

## 5. Native implementation (`mobile/modules/hadir-device-key`)

This is a local Expo module, found by Expo autolinking from `mobile/modules/`. It exposes:
- `generateDeviceKeyPair()`
- `getDevicePublicKey()`
- `signChallenge(message)`
- `deleteDevicePrivateKey()`
- `isDeviceKeyAvailable()`

| Platform | Implementation |
|---|---|
| **Android** (`HadirDeviceKeyModule.kt`) | Android Keystore, `secp256r1`, `PURPOSE_SIGN`, SHA-256. Uses **StrongBox** when the phone has it (API 28+), otherwise the TEE or software keystore. No user-authentication requirement, so phones without biometrics work. `hardwareBacked` comes from `KeyInfo` (security level on API 31+). Returns the SPKI public key and DER signatures. |
| **iOS** (`HadirDeviceKeyModule.swift`) | Created in the **Secure Enclave** (`kSecAttrTokenIDSecureEnclave`, `.privateKeyUsage`) when `SecureEnclave.isAvailable`. Otherwise a non-extractable Keychain key. Both use `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`: never synced to iCloud or restored onto another phone. No Face ID / Touch ID prompt. Returns the 65-byte X9.63 public key (the server wraps it as SPKI) and DER signatures. |

The private key is never returned to JavaScript, sent to the server or stored in AsyncStorage or SecureStore.

**App integration:**
- `mobile/src/lib/deviceBinding.ts`:
  - computes the device id
  - registers the first phone automatically
  - signs `scan/start`, the selfie (a hash of the JPEG bytes via `expo-crypto`) and photo exceptions
  - sends replacement requests
- `mobile/src/components/DeviceCard.tsx`: shows each state's message (English/Arabic, RTL) on the Home screen.

**Expo Go has no native module.** The app shows *"This version of Hadir can't secure your phone…"*, and when binding is **Required** it can't clock in. Use a development or production build.

## 6. Web (browser) devices

`public/js/devicekey.js` uses a WebCrypto ECDSA P-256 key generated with `extractable: false` and stored in IndexedDB. Script can sign with it but can't read it out. This is weaker than a phone keystore, and clearing the site's data deletes the key. The browser then counts as a new device and needs an Admin-approved replacement.

## 7. Admin screens

- **Devices** (`/admin/devices`, new nav item):
  - replacement requests, with the current and new device, reason, **Approve replacement** and **Reject**
  - a table of all devices: employee, department, platform, model, registered, last verified, status, how approved, **Remove device**
  - a toggle for removed devices
- **Employee profile → Device history:** devices, replacement requests and recent failed device checks.
- **Settings → Phone binding:** Required (default) / Optional / Off.

## 8. Rollout and existing employees

- Existing employees have no key device. Their first successful registration is approved automatically, behind the same locks and unique index.
- The older browser-credential "trusted devices" are **not** converted into key devices: there is no key to migrate, and old client-side identifiers are never trusted.
- Settings → **Phone binding**:
  - `required`: every employee attendance request must be signed. This is the default.
  - `optional`: signed requests are fully verified; unsigned ones are allowed but flagged `unsigned_device`. Use this while employees install the new app.
  - `off`: not used. The older `device_policy` check applies instead.
- Binding applies to the **employee** role. Admins and Super Admins clocking themselves in are not bound.

## 9. Tests

`tests/device-binding.test.ts` has 25 tests using real P-256 keys:
- **First device:** auto-approved with no Admin task or alert; clocks in and out; no duplicates; two simultaneous first registrations → exactly one wins.
- **Another device:** can't register, can't get a challenge, can't clock in unsigned or with its own key; signing in from it is audited.
- **Replacement:** the old device keeps working while the request is pending; approval swaps devices atomically, signs out the old one and records the Admin; rejection keeps the old device and shows the reason; two Admins approving at once → one wins; only one pending request; lost-phone revoke → the next phone still needs approval; Admins can't manage Admins.
- **Signatures:** wrong key, modified body, wrong path, expired challenge, replay, concurrent challenge reuse, cross-account challenge, clock skew, unsigned or tampered selfie, iOS raw public key, WebCrypto raw signature.
- **Rollout:** optional mode flags unsigned scans; Admins aren't bound; lateness is unchanged with signed scans.

The existing suite runs with binding `off` as a regression check (QR, selfie, lateness, night shifts, reports). Total: **136 tests passing**.

Checked by hand in the browser (local dev server):
- A browser key is created non-extractable.
- A signed request passes the device check; an unsigned one is refused.
- A second key is blocked with the correct message.
- A replacement request shows the pending message.
- On the Admin Devices page, approving swaps the devices (old → replaced, new → approved replacement).

**Not tested:** the native Android and iOS code has not been compiled or run. This PC has no Android SDK, and iOS needs a Mac or EAS.

## 10. Environment variables

None new. Device binding uses the existing database and settings.

## 11. EAS Build

```bash
cd mobile
npx eas login
npx eas build --profile development --platform android   # dev client APK for testing
npx eas build --profile preview --platform android       # internal APK
npx eas build --profile production --platform android    # Play Store bundle
npx eas build --profile production --platform ios        # needs an Apple Developer account
```

For the development build, install the APK, then run `npx expo start --dev-client`.

## 12. Production configuration

1. Deploy the server. Migration 2 runs automatically on the first request.
2. Decide on rollout: set **Phone binding = Optional** until employees have the new app build, then **Required**.
3. Tell employees: the first phone they sign in on becomes their phone; a new phone needs HR/Admin approval.
4. Write an identity-check procedure for Admins approving replacements, for example in person with an ID.

## 13. Limitations and remaining work

- **Device integrity (Play Integrity / App Attest) is not implemented.** `employee_devices.attestation_status` stays `not_checked`, and no attestation is faked. Adding it needs:
  - Android: a Google Cloud project with the Play Integrity API, a service account to decode tokens on the server, and the native call in the module.
  - iOS: the App Attest capability, `DCAppAttestService` in the module, and server-side verification of the attestation chain against Apple's App Attest root.
  - Then bind the challenge nonce into the token.
- **A rooted or jailbroken phone can still misuse its own key.** Binding proves "the same phone", not "an honest phone"; attestation narrows this. The selfie on every scan remains the check that the right person is present.
- **The phone owner can still hand over the phone itself.** Binding stops sharing a password, not sharing a phone.
- **Browser keys are software keys,** removable by clearing site data.
- **Employee correction requests** (`/me/exceptions`) are messages to Admins, not attendance changes, so they are not signed.
- The mobile app uses session tokens, not refresh tokens, so "invalidate refresh tokens" means revoking sessions.
