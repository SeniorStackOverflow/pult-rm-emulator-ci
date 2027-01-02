# Android SDK integration guide

`pult-sdk-android` **1.3.0** — Maven coordinates `dev.pult:pult-sdk-android:1.3.0`, package `dev.pult.sdk`.

> Use only on developer-owned devices or for authorized QA/testing. See [SECURITY.md](../SECURITY.md).

## 1. Get the AAR

Download `pult-sdk-android-release.aar` from the release
[`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0):

```bash
gh release download demo-apk-v1.3.0 -R SeniorStackOverflow/pult-rm-emulator-ci -p 'pult-sdk-android-release.aar' -D app/libs
```

`pult-sdk-android-release.aar` (**388,923 bytes**, SHA-256 `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`) is **completely self-contained**: all `:pult-sdk-core` classes (`PultConfig`, `PultClient`, `DiagnosticsReport`, `PultNetworkMonitor`, etc.) are merged directly into its `classes.jar`, so it works as a drop-in single AAR with no separate core dependency required.

## 2. Add it in Gradle

**Option A — local file** (`app/libs/pult-sdk-android-release.aar`):

```kotlin
// app/build.gradle.kts
dependencies {
    implementation(files("libs/pult-sdk-android-release.aar"))
}
```

**Option B — local Maven** (after `./gradlew publishToMavenLocal` in the SDK project):

```kotlin
// settings.gradle.kts
dependencyResolutionManagement { repositories { mavenLocal(); google(); mavenCentral() } }

// app/build.gradle.kts
dependencies {
    implementation("dev.pult:pult-sdk-android:1.3.0")
}
```

The AAR is `minSdk 28` and needs `android.permission.INTERNET`.

## 3. Initialize

Kotlin:

```kotlin
import dev.pult.sdk.PultConfig
import dev.pult.sdk.PultSDK

val client = PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult.example",
    deviceToken = deviceToken,          // from secure storage, never hard-coded
    config = PultConfig()               // defaults; consent is still required
)

val report = PultSDK.diagnose(applicationContext)  // DiagnosticsReport: capabilities, tiers, states
```

Java (`@JvmStatic` direct calls):

```java
import dev.pult.sdk.DiagnosticsReport;
import dev.pult.sdk.PultConfig;
import dev.pult.sdk.PultSDK;

PultSDK.connect(getApplicationContext(),
        "https://pult.example", deviceToken, new PultConfig());

DiagnosticsReport report = PultSDK.diagnose(getApplicationContext());
```

## 4. Offline behavior (NetworkCallback)

`PultAndroidNetworkMonitor` registers a `ConnectivityManager.NetworkCallback`:

- **`onLost` / no validated network** → the polling worker parks completely: no timers, no requests, no wake-ups, so there is effectively **zero battery drain** while offline.
- **`onAvailable`** → the worker is woken **immediately**, skipping any pending backoff delay, and resumes heartbeat + command long-poll.
- Commands queued in the panel while the device was offline are delivered after reconnect.

No extra code is needed — the monitor starts with `PultSDK.connect()`.

## 5. Optional ADB setup (developer-owned devices only)

```bash
# Allow the app to toggle secure settings (e.g. for test automation)
adb shell pm grant <your.package> android.permission.WRITE_SECURE_SETTINGS

# Exempt the app from Doze so the worker is not deferred during long tests
adb shell dumpsys deviceidle whitelist +<your.package>

# Enable the SDK's NotificationListener (or grant it in Settings → Notification access)
adb shell cmd notification allow_listener <your.package>/dev.pult.sdk.PultNotificationListenerService
```

Revoke when done: `pm revoke ...`, `dumpsys deviceidle whitelist -<your.package>`, `cmd notification disallow_listener ...`.
