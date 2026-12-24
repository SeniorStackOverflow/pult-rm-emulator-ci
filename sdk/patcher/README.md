# Пульт APK-патчер

Встраивает Пульт SDK (`sdk/android/PultClient`) в готовый APK без исходников
приложения: хук старта, INTERNET, пересборка, zipalign, подпись. Для APK и
устройств под вашим управлением (свои сборки, тестовые стенды, эмуляторы CI).

## Требования

- Python 3, JDK 11+ (javac/keytool), ~2 ГБ RAM
- Остальное (`apktool`, `r8`, `uber-apk-signer`) скачивается автоматически
  в `tools/` при первом запуске (или вручную: `python3 patcher.py tools`)
  с проверкой SHA-256 и атомарной заменой файлов.

## Использование

```bash
python3 patcher.py inject app.apk \
    --base-url https://pult.example --token <device-token> \
    -o app-patched.apk

# включить команду shell (sh -c) — по умолчанию выключена
python3 patcher.py inject app.apk \
    --base-url https://pult.example --token <device-token> \
    --allow-shell -o app-patched.apk

# то же + правила-замены (см. rules.example.json)
python3 patcher.py inject app.apk --base-url ... --token ... \
    -r rules.json -o app-patched.apk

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

1. `apktool d` — smali + ресурсы.
2. `javac` компилирует `PultClient`/`PultActions` + `src/Injected*` +
   сгенерированный `Config.java` (URL панели и токен).
3. `r8/d8` → dex → baksmali → smali. Кладётся в новый `smali_classesN`
   (native multidex при minSdk >= 21; при minSdk < 21 — в основной dex).
4. Хук старта: `PultApp` наследует родной Application-класс приложения
   (или `android.app.Application`), вызывает `Injected.start()` из
   `attachBaseContext` и пробрасывает всё в super. `android:name` в
   манифесте меняется на `bot.grok.pult.PultApp`; smali приложения не
   трогается.
5. `INTERNET` в манифест, если нет.
6. `apktool b` → `uber-apk-signer` (zipalign + подпись v1/v2/v3,
   debug-keystore создаётся автоматически).
7. Самопроверка: повторный decode — PultApp в манифесте, все классы SDK,
   url/токен в smali.

## Действия по умолчанию (src/InjectedActions.java)

- `ping` → `pong injected`
- `list_apps` → имя пакета приложения-хоста
- `shell` → `sh -c <command>` с правами uid приложения (отключена по умолчанию; включается флагом `--allow-shell`)

Расширяется правкой `src/InjectedActions.java` (перекомпилируется при каждом
`inject`, отдельная пересборка не нужна).

## Правила-замен (rules.json)

Секции: `smali_replace` / `text_replace` (find→replace, `regex`, `expect` —
ожидаемое число замен), `file_replace`, `file_delete`, `file_add`.
Пример: `rules.example.json`.

## Ограничения

- XAPK/AAB: сначала достаньте base-APK (сплиты не собираются в один).
- Приложение, завязанное на подпись (Play Integrity/SafetyNet), с
  debug-подписью может работать частично — это свойство переподписи.
- Сборка идёт с ресурсами; APK с экзотическими ресурсами может
  потребовать более нового apktool.
