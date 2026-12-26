# Пульт APK-патчер

Встраивает Пульт SDK (`sdk/android/PultClient`) в готовый APK без исходников
приложения: проверка структуры и SHA-256, хук старта, `INTERNET`, авто-включение
`usesCleartextTraffic` для `http://`, снятие `final` с родного `Application`,
пересборка с авто-фиксом `<attr>`, zipalign, подпись и самопроверка.
Для APK и устройств под вашим управлением (свои сборки, тестовые стенды, эмуляторы CI).

## Требования

- Python 3, JDK 11+ (`java`, `javac`, `keytool`), ~2 ГБ RAM
- Остальное (`apktool`, `r8`, `uber-apk-signer`) скачивается автоматически
  в `tools/` при первом запуске (или вручную: `python3 patcher.py tools`)
  с проверкой SHA-256 и атомарной заменой файлов.
- Команды `doctor` и `inspect` работают на чистом Python (без JDK).

## Использование

```bash
# диагностика окружения (Python, JDK, JAR-инструменты, диск)
python3 patcher.py doctor --json

# быстрая проверка APK (структура, DEX, ABI, подпись, SHA-256, XAPK/уже патчен)
python3 patcher.py inspect app.apk --json

# встроить Пульт SDK
python3 patcher.py inject app.apk \
    --base-url https://pult.example --token <device-token> \
    -o app-patched.apk

# включить команду shell (sh -c) — по умолчанию выключена
python3 patcher.py inject app.apk \
    --base-url https://pult.example --token <device-token> \
    --allow-shell -o app-patched.apk

# дополнительные опции: название приложения, свой Java-пакет SDK, cleartext HTTP, пропуск самопроверки
python3 patcher.py inject app.apk \
    --base-url http://10.0.2.2:3000 --token <device-token> \
    --app-label "My App Pult" --package com.example.agent --cleartext --skip-verify \
    -r rules.json -o app-patched.apk

# отключить авто-добавление usesCleartextTraffic для http://
python3 patcher.py inject app.apk \
    --base-url http://10.0.2.2:3000 --token <device-token> \
    --no-cleartext -o app-patched.apk

# только правила, без SDK
python3 patcher.py apply app.apk -r rules.json -o out.apk

# просто распаковать
python3 patcher.py decode app.apk out_dir
```

Env-переопределения: `JAVA_BIN/JAVAC_BIN/KEYTOOL_BIN` (если java не в PATH),
`APK_TOOLS` (каталог jar'ов, по умолчанию `tools/`), `APK_KEYSTORE`,
`JAVA_OPTS` (по умолчанию `-Xmx2200m`), `PULT_SDK_JAVA` (каталог с
`PultClient.java`, по умолчанию `../android`), `PULT_PATCHER_SRC` (каталог с
`Injected*.java`/`Config.template`, по умолчанию `./src`).

## Как устроена встройка

1. `inspect` — проверка ZIP/APK, `AndroidManifest.xml`, защита от XAPK/AAB и повторного патчинга.
2. `apktool d` — smali + ресурсы.
3. `javac` компилирует `PultClient`/`PultActions` + `src/Injected*` +
   сгенерированный `Config.java` (URL панели, токен и флаг `ALLOW_SHELL`).
4. `r8/d8` → dex → baksmali (`BaksmaliDriver` с фактическим `minSdk`) → smali. Кладётся в новый `smali_classesN`
   (native multidex при minSdk >= 21; при minSdk < 21 — в основной dex).
5. Хук старта: `PultApp` (по умолчанию `dev.pult.sdk.PultApp`, переопределяется флагом `--package`) наследует родной Application-класс приложения
   (если класс помечен `final`, модификатор аккуратно снимается) или
   `android.app.Application`, вызывает `Injected.start()` из `attachBaseContext`.
6. Манифест: добавляется `INTERNET`, при `http://` автоматически включается
   `android:usesCleartextTraffic="true"` (управляется `--cleartext`/`--no-cleartext`),
   при `--app-label` обновляется `android:label`.
7. `apktool b` (с авто-фиксом потерянных `<attr>`) → `uber-apk-signer` (zipalign + подпись v1/v2/v3,
   debug-keystore создаётся автоматически).
8. Самопроверка: повторный decode — `PultApp` в манифесте, все классы SDK,
   url/токен в smali (пропускается флагом `--skip-verify`).

В процессе сборки `patcher.py` выводит структурированные маркеры этапов
`::stage::<name> <percent>` (`validate`, `decode`, `rules`, `sdk`, `manifest`,
`build`, `sign`, `verify`, `done`), которые веб-панель отображает в виде прогресс-бара.

## Действия по умолчанию (`src/InjectedActions.java`)

SDK v2.1 поддерживает два режима без root:
- **Режим ADB без root (Shizuku, `uid 2000`)** — включается автоматически, когда на телефоне запущен **Shizuku** (через штатную «Беспроводную отладку» Android 11+) и пользователь выдал доступ приложению (`shizuku_request` в панели или в приложении Shizuku). Отключается при сборке флагом `--no-shizuku`.
- **Стандартный режим Android** — работает сразу на любом телефоне без Shizuku (автоматический откат).

Поддерживаемые команды:
- `ping` → `pong injected` (с указанием `shizuku uid=2000`, если Shizuku активен)
- `shizuku_status` / `shizuku_request` → проверка статуса и запрос разрешения Shizuku
- `list_apps` → все установленные приложения (`pm list packages -3` через Shizuku или `PackageManager`)
- `launch_app` → запуск любого приложения (`getLaunchIntentForPackage` / `monkey`)
- `terminate_app` → `am force-stop` (через Shizuku)
- `screenshot` → полный скриншот экрана (`screencap -p` через Shizuku) или скриншот окна активного Activity (`DecorView`)
- `install_app` → тихая установка APK через stdin `pm install -r -S` (через Shizuku)
- `vibrate` / `notify` → вибрация и системное уведомление
- `open_url` → открыть `http://`/`https://` ссылку (`ACTION_VIEW`)
- `clipboard_get` / `clipboard_set` → работа с буфером обмена через главный `Looper`
- `file_list` / `file_download` / `file_upload` → обзор и двусторонний обмен файлами с панелью (с откатом на Shizuku вне песочницы приложения)
- `shell` → `sh -c <command>` (`uid 2000` через Shizuku или `uid` приложения без него, таймаут 30 с; отключена по умолчанию, включается флагом `--allow-shell`)

Heartbeat передаёт реальную телеметрию устройства: модель (`Build.MANUFACTURER` + `MODEL`), заряд/зарядку, свободную/общую память, тип сети/IPv4, `activeApp` и динамические `capabilities` (`shizuku_ready` / `shizuku_available`).

Расширяется правкой `src/InjectedActions.java` (перекомпилируется при каждом
`inject`, отдельная пересборка не нужна).

## Правила-замен (`rules.json`)

Секции: `smali_replace` / `text_replace` (find→replace, `regex`, `expect` —
ожидаемое число замен), `file_replace`, `file_delete`, `file_add`.
В веб-панели `file_replace` и поле `with` в `file_add` отключены для безопасности —
используйте `content`.
Пример: `rules.example.json`.

## Ограничения

- XAPK/AAB: сначала достаньте base-APK (сплиты не собираются в один).
- Приложение, завязанное на подпись (Play Integrity/SafetyNet), с
  debug-подписью может работать частично — это свойство переподписи.
- Сборка идёт с ресурсами; APK с экзотическими ресурсами может
  потребовать более нового apktool.
