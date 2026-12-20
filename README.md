<div align="center">

<img src="docs/banner.png" alt="Pult — Android Remote Control & SDK" width="100%" />

[English](README.md) · [Русский](README.ru.md)

[![Release](https://img.shields.io/github/v/release/SeniorStackOverflow/pult-rm-emulator-ci?label=release&color=10B981)](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0)
[![Emulator E2E](https://img.shields.io/badge/CI-Android%20Emulator%20E2E-2088FF?logo=githubactions&logoColor=white)](.github/workflows/emulator-e2e.yml)
![Next.js](https://img.shields.io/badge/Next.js-15.5-000000?logo=nextdotjs)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pg-4169E1?logo=postgresql&logoColor=white)
![Android](https://img.shields.io/badge/Android-SDK%201.3.0-3DDC84?logo=android&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

**Pult** is a self-hosted remote control panel for your own phones: the **pult-rm** Next.js web panel issues commands, streams live events and manages per-account devices over a bearer-token REST API. Devices connect through the headless **pult-sdk-android 1.3.0**, a Termux companion or an ADB/IDB host bridge, and the whole loop is verified end-to-end on real Android emulators in GitHub Actions.

## Architecture

```mermaid
flowchart LR
    subgraph Panel["Web Control Panel (pult-rm, Next.js + PostgreSQL)"]
        UI[Panel UI<br/>devices · commands · files · events]
        API[REST API<br/>/api/panel/* · /api/device/*]
        SSE[Live stream<br/>/api/panel/live]
    end
    subgraph Device["Android device (pult-sdk-android 1.3.0)"]
        SDK[PultSDK<br/>long-poll · ACK results · 256-entry dedupe]
        ACC[AccessibilityService]
        NL[NotificationListenerService]
        ADB[Optional local Wireless ADB]
        NET[NetworkCallback<br/>zero-battery offline pause]
    end
    BR[Companion bridge<br/>companion/bridge_agent.py · ADB/IDB host]
    UI <--> API
    API --> SSE --> UI
    SDK <-->|bearer token · heartbeat · commands · events| API
    BR <-->|bearer token| API
    SDK --- ACC & NL & ADB & NET
```

## Key capabilities

| Area | What you get |
|---|---|
| Headless Android SDK 1.3.0 | Release AAR, no Shizuku, no `SYSTEM_ALERT_WINDOW`, no permission popups on launch; Accessibility + NotificationListener + optional local Wireless ADB |
| Diagnostics | `PultSDK.diagnose()` with OEM-specific hints and `PultSDK.can()` capability checks |
| Reliability | 256-entry command dedupe; `ConnectivityManager.NetworkCallback` puts polling to sleep offline and wakes it instantly when the network returns |
| Distribution | `maven-publish` coordinates `bot.grok:pult-sdk-android:1.3.0` |
| Embeddable Java client | Source client in [`sdk/android/`](sdk/android) (`PultClient.java`, `PultActions.java`, sample app) |
| APK patcher | Inject the client into a finished APK you control: [`sdk/patcher/`](sdk/patcher) (hook, INTERNET, rebuild, zipalign, sign) |
| Companion bridges | Termux agent `companion/pult_agent.py`, ADB/IDB host bridge `companion/bridge_agent.py`, `companion/install.sh` |
| Control panel | Next.js 15 app (`src/`), owner-managed accounts, per-account device isolation, PostgreSQL migrations in `migrations/` |
| CI | `.github/workflows/emulator-e2e.yml` runs Android emulator E2E; `scripts/e2e-*.mjs` + CLI harness in `tests/harness/` |

> The 1.3.0 AAR and demo APK are published as release binaries; this repository holds the panel, the Java source client, the companion bridges and the CI harness.

## Quickstart

### 1. Panel & tests locally

```bash
npm install
PULT_LOCAL_PANEL_PASSWORD=change-me npm run dev   # panel on http://localhost:3000
npm run test:e2e                                  # scenario suite with the adb/idb/Termux harness
```

On a hosted deployment the panel password comes from `PULT_PANEL_PASSWORD`. Real emulators: **Actions → emulator-e2e → Run workflow** (no repository secrets needed).

### 2. Android SDK / demo APK

Full integration guide: [English](docs/android-sdk.md) · [Русский](docs/android-sdk.ru.md).

Download from the [`demo-apk-v1.3.0` release](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0):

- [`pult-sdk-android-release.aar`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/download/demo-apk-v1.3.0/pult-sdk-android-release.aar) — drop-in library (~389 KB, SHA-256 `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`)
- `pult-demo-debug.apk` — install with `adb install pult-demo-debug.apk`

Quickstart:

```bash
gh release download demo-apk-v1.3.0 -R SeniorStackOverflow/pult-rm-emulator-ci -p 'pult-sdk-android-release.aar' -D app/libs
```

```kotlin
// app/build.gradle.kts
dependencies {
    implementation(files("libs/pult-sdk-android-release.aar"))
}

PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult-rm.apps.grok.bot",
    deviceToken = deviceToken,
    config = PultConfig()
)
```

The device shows as online in the [live panel](https://pult-rm.apps.grok.bot) after the first heartbeat. Verify SHA-256 checksums listed in the release notes before installing.

## Security & legitimate use

Pult is built for **developer-owned devices and authorized testing only**. The SDK never starts without explicit user consent, devices authenticate with revocable per-device bearer tokens, and the panel password is never shipped to the device. No secrets, tokens or PINs are committed to this repository — configure credentials via environment variables.

## Docs

- [Android SDK integration guide](docs/android-sdk.md) · [Русский](docs/android-sdk.ru.md)
- [Security policy](SECURITY.md)

## License

[MIT](LICENSE) © 2026 Andrei Gomonov
