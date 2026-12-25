#!/usr/bin/env bash
# Patcher e2e path: builds the sample app, injects the SDK into the built APK,
# installs the patched APK on the emulator and verifies live control through
# the local Пульт panel. Usage: scripts/ci-android-patcher.sh <api-level>
set -euo pipefail

API_LEVEL="${1:?api level}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPORT="$ROOT/android-report.json"
export PULT_E2E_REPORT="$REPORT"
export PULT_ANDROID_API="$API_LEVEL"
export ANDROID_SERIAL="${ANDROID_SERIAL:-emulator-5554}"
export PULT_ROOT="$ROOT"

adb_stabilize() {
  local serial="$ANDROID_SERIAL" attempt
  for attempt in 1 2 3; do
    adb start-server >/dev/null 2>&1 || true
    if timeout 120 adb -s "$serial" wait-for-device 2>/dev/null; then
      local i
      for i in $(seq 1 90); do
        if [[ "$(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]] \
           && adb devices | grep -qE "^${serial}[[:space:]]+device$"; then
          echo "adb ready: $serial (attempt $attempt)"
          return 0
        fi
        sleep 2
      done
    fi
    echo "adb not ready (attempt $attempt); restarting adb server" >&2
    adb kill-server >/dev/null 2>&1 || true
    sleep 3
  done
  adb devices -l >&2 || true
  return 1
}

adb_stabilize
adb shell getprop ro.build.version.sdk

login_and_create() {
  node --input-type=module - "$1" "$2" <<'EOF'
const base = process.env.PULT_URL;
const password = process.env.PULT_PANEL_PASSWORD || process.env.PULT_LOCAL_PANEL_PASSWORD;
const platform = process.argv[2];
const name = process.argv[3];
const login = await fetch(base + "/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
if (!login.ok) throw new Error("login " + login.status);
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
const created = await fetch(base + "/api/panel/devices", {
  method: "POST",
  headers: { cookie, "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ name, platform }),
});
const body = await created.json();
if (!created.ok) throw new Error(body.error || "create failed");
console.log(body.device.id + " " + body.token);
EOF
}

read -r DEVICE_ID TOKEN < <(login_and_create android "Patcher API ${API_LEVEL}")
export PULT_DEVICE_ID="$DEVICE_ID"

# 1. Build the sample app exactly like the sdk path does.
SDK_ROOT="${ANDROID_SDK_ROOT:-$ANDROID_HOME}"
yes | sdkmanager --licenses >/dev/null || true
sdkmanager "platforms;android-35" "build-tools;35.0.0" >/dev/null
cd "$ROOT/sdk/android/sample"
if ! command -v gradle >/dev/null 2>&1; then
  curl -fsSL -o /tmp/gradle.zip https://services.gradle.org/distributions/gradle-8.7-bin.zip
  unzip -q /tmp/gradle.zip -d /tmp
  export PATH="/tmp/gradle-8.7/bin:$PATH"
fi
gradle assembleDebug --no-daemon
SRC_APK="app/build/outputs/apk/debug/app-debug.apk"

# 2. Inject the SDK into the freshly built APK.
HOST_URL="$PULT_URL"
if [[ "$HOST_URL" == http://127.0.0.1:* || "$HOST_URL" == http://localhost:* ]]; then
  HOST_URL="${HOST_URL/127.0.0.1/10.0.2.2}"
  HOST_URL="${HOST_URL/localhost/10.0.2.2}"
fi
cd "$ROOT"
python3 sdk/patcher/patcher.py tools
python3 sdk/patcher/patcher.py doctor --json
python3 sdk/patcher/patcher.py inject "$ROOT/sdk/android/sample/$SRC_APK" \
  --base-url "$HOST_URL" --token "$TOKEN" --allow-shell --foreground --autostart --app-label "Pult Sample" -o /tmp/patched.apk
python3 sdk/patcher/patcher.py inspect /tmp/patched.apk --json

# 3. Install and launch: PultApp starts the client from attachBaseContext.
adb install -r /tmp/patched.apk
adb shell am start -W -n dev.pult.sdk.sample/.MainActivity

# 4. Verify live control through the panel.
node "$ROOT/scripts/patcher-e2e-verify.mjs"
