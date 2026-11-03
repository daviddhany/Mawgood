# Hadir mobile (Expo)

Native iOS/Android **employee** app with a pastel, light-only design in English and Arabic. It has three tabs: **Home** (one big scan button, today at a glance), **History**, and **Profile** (language, help requests, photo notice, password, sign out). Admin, Super Admin and the QR kiosk stay on the web app.

Expo SDK 58 · Expo Router · `expo-camera` (QR + selfie) · `expo-secure-store` · `expo-location`
· `expo-image-manipulator` · `expo-file-system`. English/Arabic strings are shared with the web
app (`../public/js/locales`), plus a few mobile-only ones in `src/lib/mobileStrings.ts`.

## Run with Expo Go (development)

1. Start the Hadir server so your phone can reach it. In `../.env` set `HOST=0.0.0.0`, then:
   ```bash
   npm --prefix .. start
   ```
   Windows may ask whether Node.js can accept connections on private networks. Allow it.
2. Install dependencies and start Metro. If your PC has several network adapters (VPN, VMware,
   WSL), pin the Wi-Fi address, e.g. in PowerShell:
   ```powershell
   $env:REACT_NATIVE_PACKAGER_HOSTNAME = '192.168.1.6'; npx expo start
   ```
3. Phone and PC on the same Wi-Fi. Open **Expo Go** and scan the QR code shown in the terminal
   (iPhone: scan with the Camera app).
4. Sign in with an employee account. The app talks to `http://<Metro host>:3100` by default; the
   address is shown under the sign-in form. To point it elsewhere set `EXPO_PUBLIC_API_URL`.

Expo Go only allows plain `http://` in development. Production must use `https://`.

## Web preview (design checks only)

Press `w` in Metro, or open http://localhost:8081, with `DEV_CORS_ORIGINS=http://localhost:8081` in `../.env`. In the browser, tokens are kept in `sessionStorage` and the camera and upload steps don't work. Employees should use the native app or the main web app.

## How it differs from the web client

| | Web | Mobile |
|---|---|---|
| Session | HttpOnly `SameSite=Strict` cookie + CSRF token | `Authorization: Bearer` token in the iOS Keychain / Android Keystore (`expo-secure-store`, this-device-only) |
| Device credential | HttpOnly cookie | `X-Device-Token` header, also in secure storage; kept across sign-outs so the phone stays the same device |
| CSRF | Required | Not needed: browsers never attach Bearer headers on their own |
| Selfie | Canvas frame from `getUserMedia` | `CameraView.takePictureAsync` from the live front camera (no photo-library access), resized to 960 px, uploaded as raw JPEG |
| Location | Browser geolocation | `expo-location`, plus the OS "mocked location" flag (Android) as an extra review signal |

The server's rules are identical for both clients: the same scan-session binding (user + auth
session + device + nonce), server time, server-decided event type, review flags and audit log.
A stolen session token used from another device is refused at the selfie step (tested).

## Checks

```bash
npm run typecheck
```

```bash
npx expo-doctor
```

```bash
npx expo export --platform android --output-dir <some temp dir>
```

## Production builds

Use EAS (`npx eas-cli@latest build`), with `EXPO_PUBLIC_API_URL` set to the HTTPS server. The
camera and location permission texts are set in `app.json` (`expo-camera` / `expo-location`
plugins); microphone access is disabled. Admin accounts that require MFA must enrol once on the
web app; the mobile app then asks for the 6-digit code.

## Limits

A native app is a little harder to fake than a web page: there's no file picker, and on Android
the OS reports mocked locations. But a rooted or jailbroken phone, an emulator, or a modified build
can still feed the camera fake frames or spoof GPS. As on the web, these controls reduce proxy
attendance and send unusual scans to human review. They don't prove who scanned.
