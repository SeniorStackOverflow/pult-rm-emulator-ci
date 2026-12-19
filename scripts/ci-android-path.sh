#!/usr/bin/env bash
# Runs one Android control path against the emulator started by the workflow.
set -euo pipefail

PATH_NAME="${1:?path}"
API_LEVEL="${2:?api}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPORT="$ROOT/android-report.json"
export PULT_E2E_REPORT="$REPORT"
export ANDROID_SERIAL="${ANDROID_SERIAL:-emulator-5554}"
export PULT_E2E_MODE=real

adb_stabilize() {
  # Deterministic ADB readiness: server up, emulator-5554 in "device" state, boot completed.
  local serial="$ANDROID_SERIAL" attempt
  for attempt in 1 2 3; do
    adb start-server >/dev/null 2>&1 || true
    if timeout 120 adb -s "$serial" wait-for-device 2>/dev/null; then
      local i
      for i in $(seq 1 90); do
        if [[ "$(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '')" == "1" ]]           && adb devices | grep -qE "^$serial[[:space:]]+device$"; then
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
  local platform="$1"
  local name="$2"
  node --input-type=module - "$platform" "$name" <<'EOF'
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

if [[ "$PATH_NAME" == "adb" ]]; then
  export PULT_E2E_SUITE=adb
  # USB-style emulator transport is already attached. Also exercise wireless adb
  # on API 30+ where the platform supports it; API 28 uses adb tcpip.
  if [[ "$API_LEVEL" -ge 30 ]]; then
    adb tcpip 5555 || true
    adb connect 127.0.0.1:5555 || true
    adb_stabilize
  else
    adb tcpip 5555 || true
    adb connect 127.0.0.1:5555 || true
    adb_stabilize
  fi
  node "$ROOT/scripts/e2e-scenarios.mjs"
  exit $?
fi

if [[ "$PATH_NAME" == "termux" ]]; then
  read -r DEVICE_ID TOKEN < <(login_and_create android "Termux API ${API_LEVEL}")
  export PULT_DEVICE_ID="$DEVICE_ID"
  # GitHub debug APKs are debuggable, so adb run-as can start the same agent.
  curl -fsSL -o /tmp/termux.apk https://github.com/termux/termux-app/releases/download/v0.118.3/termux-app_v0.118.3+github-debug_x86_64.apk
  curl -fsSL -o /tmp/termux-api.apk https://github.com/termux/termux-api/releases/download/v0.54.1/termux-api-app_v0.54.1+github.debug.apk
  adb install -r -g /tmp/termux.apk || adb install -r /tmp/termux.apk
  adb install -r -g /tmp/termux-api.apk || adb install -r /tmp/termux-api.apk
  adb shell pm grant com.termux android.permission.POST_NOTIFICATIONS 2>/dev/null || true
  adb shell input keyevent KEYCODE_WAKEUP 2>/dev/null || true
  adb shell wm dismiss-keyguard 2>/dev/null || true
  adb shell am start -W -n com.termux/.app.TermuxActivity || adb shell am start -n com.termux/.app.TermuxActivity
  deadline=$((SECONDS + 180))
  attempt=0
  until adb shell "run-as com.termux /system/bin/sh -c 'test -x /data/data/com.termux/files/usr/bin/bash && test -x /data/data/com.termux/files/usr/bin/apt-get'"; do
    attempt=$((attempt + 1))
    # On Android 15 (API 35), Termux v0.118.3 sometimes extracts usr-staging/ completely
    # but leaves an empty usr/ directory and fails to rename usr-staging -> usr.
    if (( attempt == 20 )) && adb shell "run-as com.termux /system/bin/sh -c 'test -d /data/data/com.termux/files/usr-staging/bin && test ! -e /data/data/com.termux/files/usr/bin/bash'"; then
      echo "Finalizing extracted Termux usr-staging -> usr on API ${API_LEVEL}"
      cat <<'FINALIZE_SH' > /tmp/pult_termux_finalize.sh
set -eu
BASE=/data/data/com.termux/files
STAGING="$BASE/usr-staging"
USR="$BASE/usr"
if [ -f "$STAGING/SYMLINKS.txt" ]; then
  while IFS='←' read -r target link; do
    [ -n "$target" ] && [ -n "$link" ] || continue
    mkdir -p "$(dirname "$STAGING/$link")"
    ln -sf "$target" "$STAGING/$link"
  done < "$STAGING/SYMLINKS.txt"
  rm -f "$STAGING/SYMLINKS.txt"
fi
chmod -R u+rX "$STAGING" || true
for d in bin libexec lib/apt/methods; do
  if [ -d "$STAGING/$d" ]; then
    chmod 0700 "$STAGING/$d"/* 2>/dev/null || true
  fi
done
rm -rf "$USR"
mv "$STAGING" "$USR"
FINALIZE_SH
      adb push /tmp/pult_termux_finalize.sh /data/local/tmp/pult_termux_finalize.sh
      adb shell "run-as com.termux /system/bin/sh /data/local/tmp/pult_termux_finalize.sh" || true
      continue
    fi
    if (( SECONDS > deadline )); then
      echo "Termux bootstrap did not finish" >&2
      adb shell "run-as com.termux /system/bin/sh -c 'ls -la /data/data/com.termux/files /data/data/com.termux/files/usr/bin /data/data/com.termux/files/usr-staging/bin 2>&1'" || true
      adb logcat -d -t 120 | grep -iE 'termux|bootstrap|fatal|exception' || true
      exit 1
    fi
    if (( attempt % 10 == 0 )); then
      adb shell input keyevent KEYCODE_WAKEUP 2>/dev/null || true
      adb shell wm dismiss-keyguard 2>/dev/null || true
      adb shell am start -n com.termux/.app.TermuxActivity 2>/dev/null || true
    fi
    sleep 3
  done
  TERMUX_URL="$PULT_URL"
  if [[ "$TERMUX_URL" == http://127.0.0.1:* || "$TERMUX_URL" == http://localhost:* ]]; then
    TERMUX_URL="${TERMUX_URL/127.0.0.1/10.0.2.2}"
    TERMUX_URL="${TERMUX_URL/localhost/10.0.2.2}"
  fi
  cat <<'TERMUX_SETUP' > /tmp/pult_termux_setup.sh
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export TMPDIR="$PREFIX/tmp"
export PATH="$PREFIX/bin:$PATH"
export LANG=en_US.UTF-8
export DEBIAN_FRONTEND=noninteractive
if [ -f "$PREFIX/lib/libtermux-exec.so" ]; then
  export LD_PRELOAD="$PREFIX/lib/libtermux-exec.so"
fi
mkdir -p "$TMPDIR" "$HOME"
apt-get update -y
apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" python
python --version
TERMUX_SETUP
  cat <<TERMUX_RUN > /tmp/pult_termux_run.sh
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export TMPDIR="\$PREFIX/tmp"
export PATH="\$PREFIX/bin:\$PATH"
export LANG=en_US.UTF-8
if [ -f "\$PREFIX/lib/libtermux-exec.so" ]; then
  export LD_PRELOAD="\$PREFIX/lib/libtermux-exec.so"
fi
mkdir -p "\$TMPDIR" "\$HOME"
exec python "\$HOME/pult_agent.py" --url '${TERMUX_URL}' --token '${TOKEN}'
TERMUX_RUN
  adb push "$ROOT/companion/pult_agent.py" /data/local/tmp/pult_agent.py
  adb push /tmp/pult_termux_setup.sh /data/local/tmp/pult_termux_setup.sh
  adb push /tmp/pult_termux_run.sh /data/local/tmp/pult_termux_run.sh
  adb shell "run-as com.termux /system/bin/sh -c 'mkdir -p /data/data/com.termux/files/home && cp /data/local/tmp/pult_agent.py /data/data/com.termux/files/home/pult_agent.py && cp /data/local/tmp/pult_termux_setup.sh /data/data/com.termux/files/home/pult_termux_setup.sh && cp /data/local/tmp/pult_termux_run.sh /data/data/com.termux/files/home/pult_termux_run.sh && chmod 700 /data/data/com.termux/files/home/pult_termux_setup.sh /data/data/com.termux/files/home/pult_termux_run.sh'"
  adb shell "run-as com.termux /data/data/com.termux/files/usr/bin/bash /data/data/com.termux/files/home/pult_termux_setup.sh"
  adb shell "run-as com.termux /data/data/com.termux/files/usr/bin/bash /data/data/com.termux/files/home/pult_termux_run.sh" > /tmp/termux-agent.log 2>&1 &
  sleep 2
  export PULT_E2E_SUITE=termux
  if ! node "$ROOT/scripts/e2e-scenarios.mjs"; then
    echo "=== /tmp/termux-agent.log ===" >&2
    cat /tmp/termux-agent.log >&2 || true
    exit 1
  fi
  exit 0
fi

if [[ "$PATH_NAME" == "sdk" ]]; then
  read -r DEVICE_ID TOKEN < <(login_and_create sdk "SDK API ${API_LEVEL}")
  export PULT_DEVICE_ID="$DEVICE_ID"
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
  adb install -r app/build/outputs/apk/debug/app-debug.apk
  # 10.0.2.2 is the emulator alias for the host loopback where Пульт listens.
  HOST_URL="$PULT_URL"
  if [[ "$HOST_URL" == http://127.0.0.1:* || "$HOST_URL" == http://localhost:* ]]; then
    HOST_URL="${HOST_URL/127.0.0.1/10.0.2.2}"
    HOST_URL="${HOST_URL/localhost/10.0.2.2}"
  fi
  adb shell am start -n bot.grok.pult.sample/.MainActivity --es url "$HOST_URL" --es token "$TOKEN" --ez consent true
  export PULT_E2E_SUITE=sdk
  node "$ROOT/scripts/e2e-scenarios.mjs"
  exit $?
fi

echo "unknown path $PATH_NAME" >&2
exit 2
