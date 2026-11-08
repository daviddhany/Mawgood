# Hadir — QR + selfie attendance

A responsive web app for clock-in / clock-out. An employee signs in, scans a workplace QR code
that the server rotates every 5 seconds, takes a live selfie, and the server records the event
using **server time**. Admins review flagged scans and make documented corrections; Super Admins
run the organisation. English and Arabic (RTL) are fully supported.

> **Honest scope.** QR codes, selfies, device checks and location checks *reduce* the chance of
> proxy attendance. None of them — alone or together — can prove that the employee personally
> completed a scan. See [Limits](#limits-of-the-controls).

---

## 1. Assumptions and architecture

**Assumptions**

- One organisation, one or more branches, up to a few thousand employees.
- Employees use their own phones in a modern browser (Chrome, Safari, Edge, Firefox). Each
  workplace has a screen (tablet, TV or monitor) showing the QR code.
- The app is served over HTTPS in production (browsers require it for the camera).
- Arabic-speaking staff are expected, so Arabic RTL ships alongside English.
- A single server process is the target deployment; scale-out notes are in §5.

**Architecture**

```
Phone browser ──HTTPS──┐                        ┌── SQLite (WAL) : data/hadir.db
 (SPA, jsQR, camera)   │   Node.js 24 + Express │      users, sessions, shifts, events,
                       ├──▶  server/*.ts  ──────┤      reviews, adjustments, audit_log …
Kiosk /display ──HTTPS─┘   (all rules here)     └── Encrypted files : data/selfies/xx/<uuid>.bin
                                                        AES-256-GCM, never public
```

| Concern | Choice | Why |
|---|---|---|
| Runtime | Node.js 24, TypeScript via native type-stripping | No build step, no native modules (works on Windows/Linux alike) |
| HTTP | Express 5 | Small, well known |
| Database | Built-in `node:sqlite`, WAL, triggers | Zero-ops; transactions + `BEGIN IMMEDIATE` serialise writers. Swap for Postgres when scaling out (§5) |
| Frontend | Vanilla ES modules, no framework | Strict CSP (`script-src 'self'`, no inline JS), tiny, fast on low-end phones |
| QR (server) | `qrcode` → SVG | Server generates every code |
| QR (client) | Native `BarcodeDetector` when present, else `jsQR` | Works on iOS/Android/desktop |
| Passwords | scrypt (N=2¹⁷, r=8, p=1, params stored with hash) | OWASP-recommended, built into Node |
| MFA | TOTP (RFC 6238), secret encrypted at rest, replay-protected | Works with any authenticator app |
| Selfies | AES-256-GCM, per-file IV, selfie id as AAD, EXIF stripped | Encrypted at rest; files can't be swapped |

Code map: `server/attendance.ts` (rules), `qr.ts` (tokens + kiosk), `scan.ts` (scan session +
selfie), `selfies.ts` (storage, retention), `auth.ts` / `http.ts` (sessions, CSRF, RBAC),
`admin.ts`, `superadmin.ts`, `reports.ts`, `db.ts` (schema). UI: `public/js/views/*`.

## 2. Data model and attendance workflow

**Main tables** (see `server/db.ts` for the full schema)

| Table | Purpose |
|---|---|
| `users` | Account, role (`employee`/`admin`/`super_admin`), branch, department, schedule, reviewer flag, photo exemption, encrypted TOTP secret, lockout counters |
| `sessions` | Server-side sessions (only a SHA-256 of the cookie token is stored), CSRF token, MFA state, `reauth_required`, device |
| `devices` | App-generated device credential (HttpOnly cookie, hashed) + `trusted`/`pending`/`revoked` |
| `branches`, `departments`, `schedules`, `schedule_segments`, `holidays`, `settings` | Organisation configuration |
| `display_devices` | The QR screen of each reception account (no pairing codes) |
| `qr_tokens` | Every issued workplace code: branch, display, issue/expiry, single-use consumption |
| `scan_sessions` | Binds employee + auth session + device + QR token + branch + event type + nonce; `UNIQUE(qr_token_id, user_id)` |
| `selfies` | Metadata for encrypted images (hash, size, legal hold, deletion) |
| `shifts` | One row per worked shift: original clock-in/out, *effective* times, schedule match, lateness |
| `attendance_events` | Immutable evidence (trigger blocks changes to user, type, time) with `verification_status` |
| `reviews` | Append-only review decisions with reason and previous status |
| `adjustments` | Append-only corrections: original value, adjusted value, reason, who, when |
| `exception_requests` | Employee help requests and their resolution |
| `security_alerts` | Risk signals for Admins / Super Admins |
| `audit_log` | Append-only (UPDATE/DELETE blocked by triggers) |

**Scan review** (Super Admin → Settings): **Automatic** (default) records every valid scan straight away. Risk signals are shown to Admins as tags, and an Admin can still reject a scan with a reason. **Manual** sends flagged scans and photo exceptions to the review queue.

**Attendance page** (Admins): every scan of the day with the photo, name and time side by side, updating live. Photos appear only for authorised reviewers, and each photo load is written to the audit log.

**Verification statuses**: `captured` (selfie, no risk flags) · `pending_review` (selfie + risk
flags) · `exception` (no selfie, reason recorded) · `approved` / `rejected` (after review).

**Scan flow (clock-in and clock-out are identical)**

1. Employee signs in (password → TOTP if enabled). Must have acknowledged the photo notice.
2. Kiosk shows `H1.<id>.<exp>.<hmac>` as a QR. The server rotates it every 5 s and keeps the
   previous one valid for a 5 s grace window so scans during refresh succeed.
3. `POST /api/scan/start {qr, location?}` — server verifies HMAC, expiry, DB row, display and
   branch status, single-use consumption, and per-employee reuse. It decides **clock-in vs
   clock-out itself**, computes risk flags, and creates a 2-minute scan session returning a
   random nonce (only its hash is stored).
4. App opens the front camera; the selfie is taken from the live stream (no file picker).
5. `POST /api/scan/:id/selfie` (raw JPEG + `X-Scan-Nonce`) — must come from the **same user,
   same login session, same device** with the right nonce, before expiry. An atomic
   `awaiting_selfie → processing` update guarantees only one concurrent submission wins.
   The JPEG is validated, metadata is stripped, it is encrypted and written, and the event is
   recorded in one transaction after re-checking the attendance state.
6. Result: **recorded**, **recorded – pending review** (with reasons), or **rejected** (nothing
   recorded, with a clear next step).

**Attendance rules** (documented at the top of `server/attendance.ts`)

| Situation | Rule |
|---|---|
| First / next scan | Open shift → next valid scan is clock-out; otherwise clock-in |
| Repeated scan | Within `min_event_interval_minutes` (default 5) of the last event → rejected, nothing recorded |
| Missed clock-out | Open shift older than `max_shift_hours` (default 16) → `missed_clock_out`, no hours counted until an Admin corrects it; next scan is a new clock-in |
| Overnight shift | Segment with end ≤ start (e.g. 22:00–06:00) belongs to the date it starts |
| Multiple shifts | Allowed; lateness only counts on the first shift of a scheduled segment |
| Outside schedule | Policy: `allow`, `flag` (default — recorded and reviewed) or `reject` |
| Lateness / early leave | Clock-in after start + grace → late minutes; clock-out before end − grace → early-leave minutes |
| Absence | Scheduled working day (not a holiday, after the account existed) whose segments all ended with no shift |
| No schedule | Flexible: recorded, never late/absent |
| Race between two scans | Second submission re-checks state and is rejected (`state_changed` / `repeated_scan`) |

## 3. Roles

| | Employee | Admin | Super Admin |
|---|---|---|---|
| Scan, own history, requests | ✓ | ✓ | ✓ |
| Dashboard, people, profiles, reports | | ✓ (not Super Admins) | ✓ |
| Review scans / view photos | | ✓ (photos only if authorised reviewer) | ✓ |
| Corrections (with reason) | | ✓ (never own records) | ✓ |
| Create employee accounts (numbers auto-generated from the department code, e.g. OPS-0001) | | ✓ | ✓ |
| Reset employee passwords; delete employees (deactivated instead if they have attendance history) | | ✓ | ✓ |
| Departments, locations (branches), working hours (schedules), holidays | | ✓ | ✓ |
| Create Admin / Super Admin accounts, edit roles, settings, sessions/devices, retention, audit log, alert acknowledgement | | | ✓ |

**Reception** accounts (created by Super Admins, tied to one branch) only show that branch's QR code: signing in opens the QR screen directly with no pairing code. They can't clock in, see anyone's data, use admin pages or the mobile app, and their sessions last 30 days so the front-desk screen stays on. Deactivating the account turns the screen off at once.

Admins can create employee accounts (with a password confirmation, a one-time temporary password and an audit entry). They cannot create Admin or Super Admin accounts, see or manage Super Admins, cannot review or correct their own
attendance, and no endpoint lets anyone raise their own role. Every rule is enforced on the
server (`requireAuth`, `loadTargetUser`, self-checks), not just hidden in the UI.

## 4. Setup (development)

Requires **Node.js 24+**.

```bash
npm install
```

```bash
npm run gen-secrets > .env
```

Then add `APP_ORIGIN=http://localhost:3100` and `PORT=3100` to `.env` (see `.env.example`).

**Create the first Super Admin** — runs on the server; there are no default credentials. You are
prompted for the password without echo, and will be asked to set up an authenticator app on first
sign-in:

```bash
npm run create-superadmin -- --email you@example.com --name "Your Name" --number SA-001
```

Optional demo data (refuses in production; random passwords are written to
`data/demo-credentials.txt`, which is git-ignored — delete it after use):

```bash
npm run seed-demo
```

```bash
npm start
```

Open `http://localhost:3100`. For the QR screen, sign in with a **reception** account (create one
under People with the role Reception); it opens `/display` for its branch. There are no pairing codes.

> Phones can't use the camera over plain `http://` on the LAN. To test on a phone, use HTTPS: a
> reverse proxy (below), a tunnel, or `TLS_CERT_FILE`/`TLS_KEY_FILE` with a locally trusted cert
> (e.g. `mkcert`).

**Tests** (68 tests, incl. the mobile Bearer-token path: QR, scan binding, rules, access control, corrections/audit, retention,
auth/MFA, camera error handling, i18n completeness):

```bash
npm test
```

```bash
npm run typecheck
```

## 5. Production deployment

1. Linux host with Node 24, a dedicated user, `NODE_ENV=production`.
2. `.env` with fresh keys from `npm run gen-secrets`, `APP_ORIGIN=https://attendance.example.com`
   (startup fails if it isn't https). Keep `.env` mode `600`; better, inject the keys from a
   secret manager. Keys never reach the browser.
3. Put `DATA_DIR` on an encrypted volume (LUKS / cloud disk encryption) outside any web root,
   owned by the service user, `700`. Selfies are additionally AES-GCM encrypted by the app.
4. TLS via a reverse proxy, e.g. Caddy:
   ```
   attendance.example.com {
     reverse_proxy 127.0.0.1:3100
   }
   ```
   and set `TRUST_PROXY=loopback`. HSTS and `__Host-` cookies are enabled automatically.
5. Run under systemd (`Restart=always`). Background jobs (missed clock-outs, scan-session expiry,
   selfie retention, data minimisation) run every 10 minutes in-process; `npm run retention` can
   also be scheduled via cron.
6. Back up `hadir.db` with `sqlite3 hadir.db ".backup ..."` and the selfie directory together;
   back up the keys separately (without `SELFIE_ENCRYPTION_KEY` the photos are unreadable — that is
   the point).

**Scaling out**: rate limits are in-memory and SQLite is single-host. For several instances, move
to Postgres (same schema; replace `BEGIN IMMEDIATE` with row locks/`SERIALIZABLE`), a shared rate
limiter (Redis), and object storage (S3 with SSE-KMS, private bucket, no public URLs; the app
already streams images through an authorised endpoint).

**Key rotation**: the ciphertext header carries a version byte, so a rotation script can decrypt
with the old key and re-encrypt with the new one. Rotating `QR_SIGNING_KEY` only invalidates codes
valid at that moment (≤ 20 s).

## 6. Security controls

- **One employee = one approved device**: attendance requests are signed by a non-exportable
  ECDSA P-256 key in the phone's Android Keystore / iOS Secure Enclave (or a WebCrypto key in the
  browser). The first device is approved automatically; every replacement needs an Admin. One
  sign-in at a time for employees. See [docs/DEVICE-BINDING.md](docs/DEVICE-BINDING.md).

- **Authentication**: scrypt hashes; generic login errors with constant-time dummy verification;
  per-IP and per-account rate limits; lockout after 5 failures (configurable) with an alert.
- **MFA**: TOTP, required for Admins/Super Admins by default; codes can't be replayed; 5 wrong
  codes end the session. Super Admins can reset a user's MFA (reason + audit).
- **Sessions**: random 256-bit tokens, only hashes stored; HttpOnly, `SameSite=Strict`, `Secure`
  + `__Host-` prefix on HTTPS; idle (30 min) and absolute (12 h) timeouts; revoked on logout,
  password change, role change, deactivation, device revocation; "sign out everywhere".
- **Reauthentication**: password (+ TOTP) required within 15 min for account creation, role
  changes, password/MFA resets and settings; also forced after repeated invalid scans.
- **CSRF**: per-session token header on every state-changing request + Origin check.
- **Headers**: strict CSP (no inline script/style), `frame-ancestors 'none'`, `nosniff`,
  `no-referrer`, Permissions-Policy limiting camera/geolocation to this origin, `no-store` on APIs.
- **Input validation & limits**: typed validators on every endpoint; JSON 64 KB; selfie ≤ 1.5 MB,
  JPEG structure + dimensions checked; rate limits on login, MFA, QR validation, selfie upload,
  attendance and exports. CSV exports neutralise formula injection and never contain photos.
- **Integrity**: attendance events, reviews, adjustments and the audit log are protected by
  database triggers against modification/deletion. Corrections never overwrite evidence.
- **Selfie privacy**: no public URLs; images stream through `/api/admin/selfies/:id` only for
  authorised reviewers, `Cache-Control: no-store`; every view (and every denied attempt) is
  audited. Automatic deletion after the retention period (default 30 days) unless on documented
  legal hold. Employees see a notice (purpose, who sees, retention, help/exception) and must
  acknowledge it before their first scan.
- **Minimisation**: location stored only as distance + accuracy (never coordinates); device label
  is just "Browser on OS"; no MAC addresses or invasive fingerprints; old scan failures, expired QR
  tokens and old sessions are purged.

## Limits of the controls

| Control | Helps against | Cannot guarantee |
|---|---|---|
| **Rotating signed QR (5 s, server-validated)** | Re-using a photo/screenshot of the code later; forged codes; replaying a captured token; scanning from home with an old code | A colleague on site can photograph the live code and send it to someone who scans it within ~10 s. Single-use mode narrows this further but doesn't remove it |
| **Scan-session binding (user + login session + device + nonce + 2-min TTL)** | Completing someone else's scan; splitting the flow across devices; duplicate/concurrent submissions | If the employee hands over their unlocked, signed-in phone, the binding is satisfied |
| **Live selfie** | Casual proxy clock-ins; creates a reviewable record that deters abuse | A browser can't prove liveness or that the camera wasn't fed a photo/virtual camera. The app never does face matching, so a selfie only helps when a human reviews it. It does **not** prove identity or presence |
| **Individual accounts, MFA, lockout** | Password guessing and casual password sharing | An employee who willingly shares password *and* authenticator |
| **Trusted device cookie** | Signals scans from unusual browsers; the "shared device" alert flags one phone used by several accounts | Cookies can be cleared, copied or blocked; private browsing creates a "new" device. It's a risk signal, not identity |
| **Location check (optional)** | Signals scans far from the site | GPS can be inaccurate indoors (hundreds of metres), denied, or spoofed with developer tools/apps. Only flags for review |
| **Implausible travel, repeated failures, rate limits** | Automated guessing and obvious anomalies | Patterns that look normal |

Because of these limits, risk signals send scans to **human review** rather than silently
rejecting people, and every decision needs a reason.

## Optional automated face matching / liveness (not implemented)

Face matching and liveness detection are deliberately **off and absent**; no biometric templates
are created or stored. If an organisation wants to consider them, treat it as a separate project:

- **Technical**: needs enrolment photos, a matching model with measured false-match / false-non-
  match rates across skin tones, ages and lighting; liveness in a browser is weak against
  injection attacks; results should only *flag* for review.
- **Privacy & legal**: face templates are biometric / special-category data (GDPR Art. 9, Egypt's
  PDPL 151/2020, Saudi PDPL and similar), usually requiring a documented legal basis, a DPIA,
  explicit consent or a specific legal exemption, strict retention, and in some places works-
  council consultation. Employee consent is hard to make "freely given".
- **Accessibility & fairness**: must offer a non-biometric alternative for people with facial
  differences, religious coverings, or disabilities, and must not penalise false non-matches.
- Only proceed after a separate approval and review; keep templates encrypted, separate from
  selfies, and never use them for any other purpose. Passkeys (WebAuthn) are a better first step
  for stronger, privacy-preserving device-bound sign-in.

## Branding

The logo (scan brackets, a person and a check, meaning "present") lives in `branding/` as vector SVG. `npm run build-icons` regenerates every icon from it: the iOS and Android app icons (including the Android adaptive and themed versions), the splash screen, the web favicon and the touch icons.

## Mobile app (Expo)

`mobile/` contains a native iOS/Android employee app built with Expo SDK 58. It uses the same API:
it signs in with the `X-Hadir-Client: mobile` header and receives a Bearer session token and a
device token, both kept in the phone's secure storage instead of cookies. See
[mobile/README.md](mobile/README.md) for running it with Expo Go and for production builds.

## API overview

`/api/auth/*` login, MFA, password, reauth, logout · `/api/me/*` own status, attendance, events,
requests, devices · `/api/scan/*` start, selfie, exception, cancel · `/api/display/current`
code · `/api/admin/*` dashboard, users, profiles, reviews, selfies, exceptions, adjustments,
alerts, CSV · `/api/super/*` users, org, schedules, holidays, displays, settings, sessions,
devices, legal hold, retention, audit, alert acknowledgement.
