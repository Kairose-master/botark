# BotArk for Android (Native Jetpack Compose · Zero-Server Companion)

<div align="center">
  <table>
    <tr>
      <td align="center" width="25%">
        <img src="../../docs/assets/android-onboarding.png" width="100%" alt="BotArk Android Onboarding" /><br />
        <sub><b>QR Pairing</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/android-synced.png" width="100%" alt="BotArk Android Live Sync" /><br />
        <sub><b>5-Platform List</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/android-chat.png" width="100%" alt="BotArk Android Chat & Approvals" /><br />
        <sub><b>Chat &amp; Approvals</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/android-sync-settings.png" width="100%" alt="BotArk Android Zero-Server Sync" /><br />
        <sub><b>Zero-Server Sync</b></sub>
      </td>
    </tr>
  </table>
</div>

Native **Jetpack Compose + Material 3 (Kotlin · Android 8.0+ / API 26+)** companion app for **BotArk Desktop**, matching BotArk for iOS pixel-for-pixel with **100% Zero-Server** sync and **zero Google Play Services dependency** (CameraX + offline ZXing QR scanner works on every Android device, including HarmonyOS / HyperOS / ColorOS / OriginOS).

## ✨ Two Zero-Server Sync Channels

1. **Channel 1 — Instant QR Pairing over LAN / Hotspot / Tailscale (All 5 Platforms)**
   - On BotArk Desktop, click the **QR icon** in the left sidebar (or **Settings → 手机扫码同步**) and turn on the local sync bridge (`0.0.0.0:19472`).
   - Scan the QR code with **BotArk for Android**.
   - Automatically probes all LAN and Tailscale IPs in parallel, completes a single-use pairing handshake, stores the per-device Bearer token in **Android Keystore (`EncryptedSharedPreferences`)**, and streams all 5 platforms (`Grok Bot`, `Meta Muse`, `ChatGPT Dot`, `Hark`, `Hermes`) + 1-tap security approvals live over WebSocket.
   - **Collaboration Rooms (协作群)**: continue desktop rooms with live turn/task progress, `@mention` briefs and stop controls, or tap **+** in the Rooms tab to create a new room on the paired desktop (2–6 connected desktop bots, optional initial goal, auto/manual reply mode, 1–24 turn limit). Orca bots are 1-1 only and phone-local standalone bots are excluded. Room creation is gated by the desktop's `room-create-v1` capability, so the entry is hidden when paired with an older desktop.

2. **Channel 2 — Encrypted Offline Sync Bundle (`.botark-sync`) & Hermes Direct Mode**
   - Import **AES-256-GCM** encrypted `.botark-sync` files transferred over USB, Quick Share, or messaging apps without needing the same Wi-Fi.
   - Opt-in encrypted Hermes credentials are decrypted into **Android Keystore**, enabling direct native SSE chat with remote Hermes API servers even when your Mac/PC is asleep — plus manual standalone Hermes server onboarding without a computer.

## 🛠️ Install or Build from Source

### Option 1: Direct APK Install (Fastest)
Download `BotArk-<version>-android.apk` directly from [**GitHub Releases**](https://github.com/qybaihe/botark/releases/latest) and install on any Android 8.0+ phone.

### Option 2: Build from Source with Gradle / Android Studio
```bash
cd android/BotArk
./gradlew :app:testDebugUnitTest :app:assembleDebug
```
The compiled APK is output at `app/build/outputs/apk/debug/app-debug.apk`. To install onto a USB-connected phone:
```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## 🔐 Security Model
- **Zero Cloud Servers & Zero GMS**: 100% local LAN / Hotspot / Tailscale / offline file transfer; CameraX + ZXing runs completely offline.
- **3-Way Binary-Compatible AES-256-GCM**: Verified by unit tests (`SyncProtocolTest.kt`) against exact Node.js (`mobileSyncCrypto.ts`) and Swift CryptoKit (`SyncCrypto.swift`) vectors.
- **Android Keystore Vault**: Device tokens and Hermes API keys are stored encrypted via Jetpack Security `EncryptedSharedPreferences` (`AES256_GCM`).
