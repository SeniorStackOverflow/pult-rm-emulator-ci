# Android SDK integration guide

[English](android-sdk.md) | [Русский](android-sdk.ru.md)

`pult-sdk-android` **1.3.0** is the headless Android client for the Pult control panel. Embed the published AAR in an app you build from source, call `PultSDK.connect(...)`, and the device appears online in the panel.

| | |
|---|---|
| Maven coordinates | `bot.grok:pult-sdk-android:1.3.0` |
| Package | `bot.grok.pult` |
| Library minSdk | 24 |
| Live panel | [https://pult-rm.apps.grok.bot](https://pult-rm.apps.grok.bot) |
| Release | [`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0) |

The AAR is a drop-in library: `:pult-sdk-core` classes (`PultConfig`, `PultClient`, `DiagnosticsReport`, `PultNetworkMonitor`, and the rest) are merged into `classes.jar`. No separate core artifact is required.

## Scope and security

Use Pult only on **developer-owned devices** and for **authorized QA/testing**. Read the [security policy](../SECURITY.md) before you ship a build.

- Collect explicit user consent in the host app before calling `PultSDK.connect(...)`.
- Store the per-device bearer token in secure storage. Keep tokens, panel passwords, and PINs out of source control.
- Respect Android platform limits for screenshots, clipboard, SMS, and files. When a permission or foreground grant is missing, return an error from the command.
- This guide covers **source Gradle integration** of the AAR. See [Out of scope](#out-of-scope).

## Requirements

- Android app module with `minSdk` 24 or higher
- JDK 17 and a current Android Gradle Plugin
- Kotlin Android plugin, or `org.jetbrains.kotlin:kotlin-stdlib` on a Java-only module (the AAR is compiled from Kotlin and does not bundle the standard library)
- Network access to your panel (`INTERNET` and `ACCESS_NETWORK_STATE` are declared by the AAR and merge into the host manifest)
- A device token issued by the panel

The AAR also merges optional capability permissions (`POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK`, location, SMS, and `WRITE_SECURE_SETTINGS`). Dangerous permissions still need a runtime grant from the user, or an [ADB grant](#optional-adb-setup-developer-owned-devices-only) on a device you own.

## 5-minute quickstart

1. Open the [live panel](https://pult-rm.apps.grok.bot) or a local panel (`PULT_LOCAL_PANEL_PASSWORD=change-me npm run dev`, then [http://localhost:3000](http://localhost:3000)).
2. Create a device and copy the bearer token. The panel shows the token once.
3. Download the AAR into the app module:

```bash
mkdir -p app/libs
gh release download demo-apk-v1.3.0 \
  -R SeniorStackOverflow/pult-rm-emulator-ci \
  -p 'pult-sdk-android-release.aar' \
  -D app/libs
```

4. Add the local AAR in Gradle (Kotlin DSL or Groovy — see [Gradle setup](#gradle-setup)).
5. After the user consents, connect:

```kotlin
PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult-rm.apps.grok.bot",
    deviceToken = deviceToken,
    config = PultConfig()
)
```

6. Install and launch the app. Within a few seconds the panel marks the device **online** (heartbeat window: 45 seconds). Send `ping` from the panel to confirm the command loop.

Verify the download before you commit or ship it:

```bash
# Linux
sha256sum app/libs/pult-sdk-android-release.aar

# macOS
shasum -a 256 app/libs/pult-sdk-android-release.aar
```

Expected SHA-256: `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`  
Expected size: **388,923 bytes**

## Get the AAR

Download `pult-sdk-android-release.aar` from the release
[`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0):

```bash
gh release download demo-apk-v1.3.0 -R SeniorStackOverflow/pult-rm-emulator-ci -p 'pult-sdk-android-release.aar' -D app/libs
```

Direct URL:

```text
https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/download/demo-apk-v1.3.0/pult-sdk-android-release.aar
```

`pult-sdk-android-release.aar` (**388,923 bytes**, SHA-256 `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`) is **completely self-contained**: all `:pult-sdk-core` classes (`PultConfig`, `PultClient`, `DiagnosticsReport`, `PultNetworkMonitor`, etc.) are merged directly into its `classes.jar`, so it works as a drop-in single AAR with no separate core dependency required.

The same release also publishes `pult-demo-debug.apk` (package `bot.grok.pult.demo`) if you want a ready-made host for panel checks:

```bash
adb install pult-demo-debug.apk
```

Demo APK SHA-256: `9dea2cfe365fc84799e6999fa723f01e7d0a4dde8400b208bee0d527a7872545` (1,021,278 bytes).

## Gradle setup

A local AAR file does not pull transitive dependencies. Kotlin modules already ship `kotlin-stdlib`. Java-only modules must add it.

The AAR declares `minSdk 24`. Keep the host `minSdk` at 24 or higher.

### Option A — local file

Place the file at `app/libs/pult-sdk-android-release.aar`.

**Kotlin DSL** (`app/build.gradle.kts`):

```kotlin
android {
    defaultConfig {
        minSdk = 24
    }
}

dependencies {
    implementation(files("libs/pult-sdk-android-release.aar"))
    // Java-only modules:
    // implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
}
```

**Groovy** (`app/build.gradle`):

```groovy
android {
    defaultConfig {
        minSdk 24
    }
}

dependencies {
    implementation files('libs/pult-sdk-android-release.aar')
    // Java-only modules:
    // implementation 'org.jetbrains.kotlin:kotlin-stdlib:2.0.21'
}
```

### Option B — `mavenLocal`

Publish from the SDK project with `./gradlew publishToMavenLocal`, then depend on the coordinates.

**Kotlin DSL**

```kotlin
// settings.gradle.kts
dependencyResolutionManagement {
    repositories {
        mavenLocal()
        google()
        mavenCentral()
    }
}

// app/build.gradle.kts
dependencies {
    implementation("bot.grok:pult-sdk-android:1.3.0")
}
```

**Groovy**

```groovy
// settings.gradle
dependencyResolutionManagement {
    repositories {
        mavenLocal()
        google()
        mavenCentral()
    }
}

// app/build.gradle
dependencies {
    implementation 'bot.grok:pult-sdk-android:1.3.0'
}
```

If the project still declares repositories in the root `build.gradle`, add `mavenLocal()` to that repository list as well.

The AAR already declares `android.permission.INTERNET`. You can repeat it in the host manifest if you want the permission visible next to the rest of the app’s manifest.

## Initialize

Call `connect` from `Application.onCreate()` or from the first screen after consent. Pass `applicationContext`. All public entry points are `@JvmStatic`, so Java calls `PultSDK` directly.

Recommended production config: require consent, use `ConsentPolicy.HOST_CALLBACK`, and answer each `PultConsentRequest` with `grantConsent` or `denyConsent`.

### Kotlin

```kotlin
import bot.grok.pult.Capability
import bot.grok.pult.ConsentPolicy
import bot.grok.pult.PultConfig
import bot.grok.pult.PultSDK

val config = PultConfig(
    requireConsent = true,
    consentPolicy = ConsentPolicy.HOST_CALLBACK,
    onConsentRequired = { request ->
        // Show your consent UI, then:
        PultSDK.grantConsent(request.action, request.command.commandId)
        // or: PultSDK.denyConsent(request.action, request.command.commandId)
    },
    useForegroundService = true,
    autoRestart = true
)

val client = PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult-rm.apps.grok.bot",
    deviceToken = deviceToken,          // from secure storage, never hard-coded
    config = config
)

val report = PultSDK.diagnose(applicationContext)  // DiagnosticsReport: capabilities, tiers, states
val accessibility = PultSDK.can(applicationContext, Capability.ACCESSIBILITY)
```

`PultSDK.connect(context, serverUrl, deviceToken)` is also available and uses `PultConfig()` defaults.

### Java (`@JvmStatic`)

```java
import bot.grok.pult.Capability;
import bot.grok.pult.CapabilityState;
import bot.grok.pult.ConsentPolicy;
import bot.grok.pult.DiagnosticsReport;
import bot.grok.pult.PultConfig;
import bot.grok.pult.PultSDK;

PultConfig config = PultConfig.builder()
        .requireConsent(true)
        .consentPolicy(ConsentPolicy.HOST_CALLBACK)
        .onConsentRequired(request -> {
            // Show your consent UI, then:
            PultSDK.grantConsent(request.getAction(), request.getCommand().getCommandId());
        })
        .useForegroundService(true)
        .autoRestart(true)
        .build();

PultSDK.connect(getApplicationContext(),
        "https://pult-rm.apps.grok.bot", deviceToken, config);

DiagnosticsReport report = PultSDK.diagnose(getApplicationContext());
CapabilityState accessibility = PultSDK.can(getApplicationContext(), Capability.ACCESSIBILITY);
```

Stop the session with `PultSDK.disconnect()`. Query liveness with `PultSDK.isActive()` and `PultSDK.status()` (`IDLE`, `CONNECTING`, `CONNECTED`, `RECONNECTING`, `DISCONNECTED`, `AUTH_FAILED`).

### `PultConfig` options

`PultConfig()` and `PultConfig.builder()` share these defaults.

| Option | Default | Purpose |
|---|---|---|
| `heartbeatIntervalMs` | `15000` | Heartbeat period. The panel marks a device online while the last heartbeat is newer than 45 seconds. |
| `pollWaitSeconds` | `1` | Long-poll wait hint sent to `/api/device/commands/next`. |
| `pollIntervalMs` | `1500` | Delay between poll cycles when the panel returns no command. |
| `requestTimeoutMs` | `15000` | HTTP read timeout. |
| `connectTimeoutMs` | `10000` | HTTP connect timeout. |
| `maxConcurrentCommands` | `4` | In-flight command limit. |
| `requireConsent` | `null` | `true` selects `HOST_CALLBACK`. `false` turns the per-command consent gate off. Leave unset to use `consentPolicy`. |
| `consentPolicy` | `null` | `HOST_CALLBACK` or `AUTO_ALLOW_SAFE`. When both this and `requireConsent` are unset, the runtime uses `AUTO_ALLOW_SAFE`. |
| `consentTimeoutMs` | `60000` | How long a command waits for `grantConsent` / `denyConsent`. |
| `grantedActions` | empty | Actions already approved for this process. |
| `appVersion` / `activeApp` | `null` | Optional labels reported with telemetry. |
| `sandboxDir` | `null` | Optional working directory for file commands. |
| `handlers` | empty | Custom command handlers. Also `PultSDK.registerHandler(type, handler)` after `connect`. |
| `onStatusChange` | `null` | `(status, message) -> Unit` |
| `onConsentRequired` | `null` | Called with a `PultConsentRequest` (`action`, `command`, `reason`). |
| `onCommandReceived` / `onCommandCompleted` | `null` | Command lifecycle callbacks. |
| `onHeartbeat` | `null` | Called after a successful heartbeat. |
| `onOpenUrl` / `onNotification` | `null` | Host hooks for URL and notification commands. |
| `onError` | `null` | Session error callback. |
| `useForegroundService` | `true` | Start `PultForegroundService` with the session. |
| `foregroundService` | resolved defaults | Channel `pult-sdk`, title `Pult`, text `Remote management is active`, id `7101`. |
| `notificationTitle` / `notificationText` | `null` | Override the foreground notification copy. |
| `autoRestart` | `true` | Persist the session and restore it after process death, reboot, or package replace. |
| `showPermissionPrompts` | `false` | The SDK does not open permission screens on launch. |
| `autoEnableWirelessAdb` | `true` | Best-effort local Wireless ADB bring-up when the platform allows it. |
| `localAdbHost` / `localAdbPort` | `127.0.0.1` / `5555` | Local ADB endpoint. |
| `encryptionKey` | `null` | Optional payload key. |

`ConsentPolicy.HOST_CALLBACK` asks the host for every gated action. `ConsentPolicy.AUTO_ALLOW_SAFE` runs the SDK’s safe action set immediately and asks only for sensitive actions when `onConsentRequired` is set. The host app still has to collect session consent before `connect`.

`serverUrl` must start with `http://` or `https://`. Prefer HTTPS for any panel that is not on the local machine.

## Always-on background resilience

`PultSDK.connect()` starts the session, the network monitor, and (by default) the foreground service. `PultInitProvider` restores a saved session when the process starts. No extra wiring is required for the paths below.

### `PultForegroundService`

When `useForegroundService` is true, the SDK starts `PultForegroundService` (`foregroundServiceType="dataSync"`). The ongoing notification uses channel `pult-sdk` and the default text `Remote management is active`. On Android 13+, grant `POST_NOTIFICATIONS` if you want that notification to be visible.

If the task is removed and `autoRestart` is on, the service schedules a restart. `PultSDK.disconnect()` stops the service.

### Keep-alive watchdog (`PultWatchdogJob`)

The published 1.3.0 AAR implements the keep-alive watchdog as `PultWatchdogJob`, a persisted `JobService`. `PultRestart.scheduleJob()` enqueues job id `7104` with a 5 second minimum latency and a 30 second override deadline.

When the job runs, it calls `PultSDK.restore(context)` if `PultConnectionStore` still has `autoConnect` set. The same restore path runs from:

- `PultInitProvider` on process start
- `PultBootReceiver` on `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED`
- `PultForegroundService` if the session dropped while the service was alive

Call `PultSDK.disconnect()` to clear the session and stop restore.

### Offline behavior (`PultAndroidNetworkMonitor`)

`PultAndroidNetworkMonitor` registers a `ConnectivityManager.NetworkCallback`:

- **`onLost` / no validated network** → the polling worker parks completely: no timers, no requests, no wake-ups, so there is effectively **zero battery drain** while offline.
- **`onAvailable`** → the worker is woken **immediately**, skipping any pending backoff delay, and resumes heartbeat + command long-poll.
- Commands queued in the panel while the device was offline are delivered after reconnect.

No extra code is needed — the monitor starts with `PultSDK.connect()`.

A network is treated as usable when it is validated (`NET_CAPABILITY_VALIDATED`). Captive portals and airplane mode keep the worker parked until a validated network returns.

### Health tiers: `PultSDK.diagnose()` and `PultSDK.can()`

`diagnose(context)` returns a `DiagnosticsReport`:

- `sdkVersion` (`1.3.0`)
- `androidSdkInt`
- `oem` (`miui`, `one_ui`, or `stock`)
- `capabilities` — a list of `CapabilityState`
- `overall` — `Tier.FULL`, `Tier.DEGRADED`, or `Tier.UNAVAILABLE`

`can(context, capability)` returns one `CapabilityState`: `available`, `tier`, `reason`, `fixHint`, `checkedAtMs`.

| `Capability` | What it checks |
|---|---|
| `ACCESSIBILITY` | Pult accessibility service enabled |
| `NOTIFICATION_LISTENER` | Notification access granted |
| `READ_SMS` | `READ_SMS` runtime grant |
| `FOREGROUND_SERVICE` | Foreground service running |
| `WIRELESS_DEBUG` | Wireless debugging / local ADB reachability |
| `MDNS_DISCOVERY` | mDNS discovery (Android 11+) |
| `LOCATION` | Location grant for the optional map card |
| `BATTERY_UNRESTRICTED` | App ignored by battery optimizations |
| `OVERLAY_NONE` | Host manifest does not declare `SYSTEM_ALERT_WINDOW` |

Each failed check includes an OEM-aware `fixHint`. Xiaomi / Redmi / POCO builds point at MIUI battery saver and Autostart. Samsung builds point at One UI unrestricted battery. Other devices get the stock Android unrestricted-battery path.

`report.toJson()` and `report.compactCaps()` are available when you want to log or upload the snapshot.

### Command ACK and dedupe

Every panel command carries a `commandId`. The client keeps a persistent **256-entry** ring (`CommandLedger` + `PrefsCommandLedgerStore`):

| ACK | Meaning |
|---|---|
| `ACK_OK` | Command ran and the result was reported |
| `ACK_DUP` | `commandId` was already executed; the stored result is replayed and the action is not run again |
| `NACK_FATAL` | Permanent failure (`permission_missing`, blocked action, consent denied, and similar) |
| `NACK_RETRYABLE` | Transient failure; the panel may retry |

Results go to `POST /api/device/commands/{id}/result`. Duplicate delivery after a reconnect or process restart is safe: the ledger survives process death.

## Optional ADB setup (developer-owned devices only)

These grants are for lab devices and emulators you control. Revoke them when the session is over.

```bash
# Allow the app to toggle secure settings (e.g. for test automation)
adb shell pm grant <your.package> android.permission.WRITE_SECURE_SETTINGS

# Exempt the app from Doze so the worker is not deferred during long tests
adb shell dumpsys deviceidle whitelist +<your.package>

# Enable the SDK's NotificationListener (or grant it in Settings → Notification access)
adb shell cmd notification allow_listener <your.package>/bot.grok.pult.PultNotificationListenerService
```

Accessibility, when a test needs UI automation:

```bash
adb shell settings put secure enabled_accessibility_services \
  <your.package>/bot.grok.pult.PultAccessibilityService
adb shell settings put secure accessibility_enabled 1
```

Revoke when done:

```bash
adb shell pm revoke <your.package> android.permission.WRITE_SECURE_SETTINGS
adb shell dumpsys deviceidle whitelist -<your.package>
adb shell cmd notification disallow_listener <your.package>/bot.grok.pult.PultNotificationListenerService
adb shell settings put secure enabled_accessibility_services ""
adb shell settings put secure accessibility_enabled 0
```

`WRITE_SECURE_SETTINGS` is a privileged permission. `pm grant` works on developer-owned devices and emulators with USB debugging. Production installs cannot obtain it from the Play grant flow.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Device never appears online | Token matches the device created in the panel; `serverUrl` is reachable from the phone; `INTERNET` is present; `PultSDK.connect` ran after consent; `PultSDK.status()` is `CONNECTED`. |
| Device flaps offline | Heartbeats must arrive at least every 45 seconds. Confirm the process is alive, the foreground service is running, and the OEM battery policy is unrestricted (`PultSDK.can(..., BATTERY_UNRESTRICTED)`). |
| `AUTH_FAILED` | Token was rotated or the device was revoked. Issue a new token in the panel and reconnect. |
| Commands stay queued | Device is offline or parked. Restore a validated network; the monitor wakes the worker on `onAvailable`. |
| Duplicate command results | Expected after reconnect: the 256-entry ledger replies `ACK_DUP` and skips re-execution. |
| `diagnose()` reports `DEGRADED` | Read each `CapabilityState.fixHint`. Typical gaps: accessibility off, notification access off, battery optimized, wireless debugging off. |
| Foreground notification missing | On API 33+ grant `POST_NOTIFICATIONS`. Confirm `useForegroundService` is true. |
| Session dies after swipe-away | Leave `autoRestart` enabled so `PultWatchdogJob` and `PultForegroundService` can restore. Aggressive OEM killers still need the battery exemption. |
| `ClassNotFoundException` for Kotlin types | Add `kotlin-stdlib` on a Java-only module. Local `files(...)` AARs do not bring transitive dependencies. |
| Gradle cannot resolve `bot.grok:pult-sdk-android:1.3.0` | Run `publishToMavenLocal` in the SDK project, and put `mavenLocal()` in the repository list. For a downloaded AAR, use Option A. |
| Checksum mismatch | Re-download the release asset. Expected SHA-256 is `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`. |
| Cleartext HTTP to a local panel | Use HTTPS in production. For a LAN debug panel, enable cleartext only on the debug build. |
| Notification or UI commands fail | Grant Notification access / Accessibility in system settings, or use the ADB commands above on a device you own. |

Useful logs: `adb logcat -s PultSDK PultClient PultForegroundService PultWatchdogJob`.

## Out of scope

This guide documents **source Gradle integration** of `pult-sdk-android-release.aar` into an Android application you compile yourself.

Binary APK patching and injecting the SDK into third-party APKs are out of scope for this document. Use the AAR from the app module’s Gradle files, ship a host you control, and keep panel credentials off the device image except for the per-device token you issue.

## See also

- [README](../README.md) · [README на русском](../README.ru.md)
- [Security policy](../SECURITY.md)
- [Java source client](../sdk/android/README.md) used by the in-repo sample and CI harness
- Live panel: [https://pult-rm.apps.grok.bot](https://pult-rm.apps.grok.bot)
