# Руководство по интеграции Android SDK

[English](android-sdk.md) | [Русский](android-sdk.ru.md)

`pult-sdk-android` **1.3.0** — headless-клиент Android для панели управления Пульт. Подключите опубликованный AAR к приложению, которое вы собираете из исходников, вызовите `PultSDK.connect(...)` — и устройство появится в панели как онлайн.

| | |
|---|---|
| Maven-координаты | `bot.grok:pult-sdk-android:1.3.0` |
| Пакет | `bot.grok.pult` |
| minSdk библиотеки | 24 |
| Живая панель | [https://pult-rm.apps.grok.bot](https://pult-rm.apps.grok.bot) |
| Релиз | [`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0) |

AAR самодостаточен: классы `:pult-sdk-core` (`PultConfig`, `PultClient`, `DiagnosticsReport`, `PultNetworkMonitor` и остальные) уже лежат в `classes.jar`. Отдельный артефакт core не нужен.

## Область применения и безопасность

Используйте Пульт только на **собственных устройствах разработчика** и для **авторизованного QA/тестирования**. Перед публикацией сборки прочитайте [политику безопасности](../SECURITY.md).

- До вызова `PultSDK.connect(...)` получите явное согласие пользователя в приложении-хосте.
- Храните bearer-токен устройства в защищённом хранилище. Токены, пароль панели и PIN-коды в git не попадают.
- Соблюдайте ограничения Android для снимков экрана, буфера обмена, SMS и файлов. Если нет разрешения или foreground-доступа, верните ошибку.
- Это руководство описывает **подключение AAR через Gradle в исходном проекте**. См. раздел [Вне области](#вне-области).

## Требования

- Модуль Android-приложения с `minSdk` 24 или выше
- JDK 17 и актуальный Android Gradle Plugin
- Плагин Kotlin Android либо зависимость `org.jetbrains.kotlin:kotlin-stdlib` в Java-модуле (AAR собран из Kotlin и стандартную библиотеку не включает)
- Сеть до вашей панели (`INTERNET` и `ACCESS_NETWORK_STATE` объявлены в AAR и попадают в манифест хоста при merge)
- Токен устройства, выданный панелью

AAR также добавляет разрешения для опциональных возможностей (`POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK`, геолокация, SMS и `WRITE_SECURE_SETTINGS`). Опасные разрешения по-прежнему выдаёт пользователь во время работы приложения либо [команда ADB](#опциональная-настройка-через-adb-только-свои-устройства) на устройстве, которым вы владеете.

## Быстрый старт за 5 минут

1. Откройте [живую панель](https://pult-rm.apps.grok.bot) или локальную (`PULT_LOCAL_PANEL_PASSWORD=change-me npm run dev`, затем [http://localhost:3000](http://localhost:3000)).
2. Создайте устройство и скопируйте bearer-токен. Панель показывает токен один раз.
3. Скачайте AAR в модуль приложения:

```bash
mkdir -p app/libs
gh release download demo-apk-v1.3.0 \
  -R SeniorStackOverflow/pult-rm-emulator-ci \
  -p 'pult-sdk-android-release.aar' \
  -D app/libs
```

4. Подключите локальный AAR в Gradle (Kotlin DSL или Groovy — см. [Настройка Gradle](#настройка-gradle)).
5. После согласия пользователя выполните подключение:

```kotlin
PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult-rm.apps.grok.bot",
    deviceToken = deviceToken,
    config = PultConfig()
)
```

6. Установите и запустите приложение. Через несколько секунд панель отметит устройство как **онлайн** (окно heartbeat: 45 секунд). Отправьте `ping` из панели и убедитесь, что цикл команд работает.

Перед коммитом или поставкой сверьте контрольную сумму:

```bash
# Linux
sha256sum app/libs/pult-sdk-android-release.aar

# macOS
shasum -a 256 app/libs/pult-sdk-android-release.aar
```

Ожидаемый SHA-256: `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`  
Ожидаемый размер: **388 923 байт**

## Как получить AAR

Скачайте `pult-sdk-android-release.aar` из релиза
[`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0):

```bash
gh release download demo-apk-v1.3.0 -R SeniorStackOverflow/pult-rm-emulator-ci -p 'pult-sdk-android-release.aar' -D app/libs
```

Прямая ссылка:

```text
https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/download/demo-apk-v1.3.0/pult-sdk-android-release.aar
```

`pult-sdk-android-release.aar` (**388 923 байт**, SHA-256 `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`) **полностью самодостаточен**: все классы `:pult-sdk-core` (`PultConfig`, `PultClient`, `DiagnosticsReport`, `PultNetworkMonitor` и т.д.) влиты прямо в его `classes.jar`, поэтому библиотека подключается одним AAR без отдельной зависимости core.

В том же релизе есть `pult-demo-debug.apk` (пакет `bot.grok.pult.demo`) — готовый хост для проверки панели:

```bash
adb install pult-demo-debug.apk
```

SHA-256 демо-APK: `9dea2cfe365fc84799e6999fa723f01e7d0a4dde8400b208bee0d527a7872545` (1 021 278 байт).

## Настройка Gradle

Локальный файл AAR не подтягивает транзитивные зависимости. В Kotlin-модуле `kotlin-stdlib` уже есть. В Java-модуле её нужно добавить явно.

AAR объявляет `minSdk 24`. У хоста `minSdk` должен быть 24 или выше.

### Вариант A — локальный файл

Положите файл в `app/libs/pult-sdk-android-release.aar`.

**Kotlin DSL** (`app/build.gradle.kts`):

```kotlin
android {
    defaultConfig {
        minSdk = 24
    }
}

dependencies {
    implementation(files("libs/pult-sdk-android-release.aar"))
    // Java-модули:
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
    // Java-модули:
    // implementation 'org.jetbrains.kotlin:kotlin-stdlib:2.0.21'
}
```

### Вариант B — `mavenLocal`

Опубликуйте SDK командой `./gradlew publishToMavenLocal`, затем подключите координаты.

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

Если репозитории всё ещё объявлены в корневом `build.gradle`, добавьте `mavenLocal()` туда.

AAR уже содержит `android.permission.INTERNET`. При желании продублируйте разрешение в манифесте хоста, чтобы оно было видно рядом с остальными.

## Инициализация

Вызывайте `connect` из `Application.onCreate()` или с первого экрана после согласия. Передавайте `applicationContext`. Все публичные точки входа помечены `@JvmStatic`, поэтому из Java можно вызывать `PultSDK` напрямую.

Рекомендуемая конфигурация для рабочей сборки: включить согласие, выбрать `ConsentPolicy.HOST_CALLBACK` и отвечать на каждый `PultConsentRequest` через `grantConsent` или `denyConsent`.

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
        // Покажите свой экран согласия, затем:
        PultSDK.grantConsent(request.action, request.command.commandId)
        // или: PultSDK.denyConsent(request.action, request.command.commandId)
    },
    useForegroundService = true,
    autoRestart = true
)

val client = PultSDK.connect(
    context = applicationContext,
    serverUrl = "https://pult-rm.apps.grok.bot",
    deviceToken = deviceToken,          // из защищённого хранилища, не из исходников
    config = config
)

val report = PultSDK.diagnose(applicationContext)  // DiagnosticsReport: возможности, уровни, состояния
val accessibility = PultSDK.can(applicationContext, Capability.ACCESSIBILITY)
```

Доступен и короткий вызов `PultSDK.connect(context, serverUrl, deviceToken)` со значениями `PultConfig()` по умолчанию.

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
            // Покажите свой экран согласия, затем:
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

Остановка сессии: `PultSDK.disconnect()`. Проверка: `PultSDK.isActive()` и `PultSDK.status()` (`IDLE`, `CONNECTING`, `CONNECTED`, `RECONNECTING`, `DISCONNECTED`, `AUTH_FAILED`).

### Параметры `PultConfig`

У `PultConfig()` и `PultConfig.builder()` одни и те же значения по умолчанию.

| Параметр | По умолчанию | Назначение |
|---|---|---|
| `heartbeatIntervalMs` | `15000` | Период heartbeat. Панель считает устройство онлайн, пока последний heartbeat моложе 45 секунд. |
| `pollWaitSeconds` | `1` | Подсказка long-poll для `/api/device/commands/next`. |
| `pollIntervalMs` | `1500` | Пауза между опросами, если панель не вернула команду. |
| `requestTimeoutMs` | `15000` | Таймаут чтения HTTP. |
| `connectTimeoutMs` | `10000` | Таймаут установки HTTP-соединения. |
| `maxConcurrentCommands` | `4` | Лимит одновременно выполняемых команд. |
| `requireConsent` | `null` | `true` выбирает `HOST_CALLBACK`. `false` отключает согласие на отдельные команды. Если не задано, используется `consentPolicy`. |
| `consentPolicy` | `null` | `HOST_CALLBACK` или `AUTO_ALLOW_SAFE`. Если не заданы ни политика, ни `requireConsent`, runtime берёт `AUTO_ALLOW_SAFE`. |
| `consentTimeoutMs` | `60000` | Сколько команда ждёт `grantConsent` / `denyConsent`. |
| `grantedActions` | пусто | Действия, уже одобренные в этом процессе. |
| `appVersion` / `activeApp` | `null` | Необязательные метки для телеметрии. |
| `sandboxDir` | `null` | Необязательный рабочий каталог для файловых команд. |
| `handlers` | пусто | Свои обработчики команд. После `connect` можно вызвать `PultSDK.registerHandler(type, handler)`. |
| `onStatusChange` | `null` | `(status, message) -> Unit` |
| `onConsentRequired` | `null` | Вызывается с `PultConsentRequest` (`action`, `command`, `reason`). |
| `onCommandReceived` / `onCommandCompleted` | `null` | Колбэки жизненного цикла команды. |
| `onHeartbeat` | `null` | Вызывается после успешного heartbeat. |
| `onOpenUrl` / `onNotification` | `null` | Хуки хоста для URL и уведомлений. |
| `onError` | `null` | Колбэк ошибок сессии. |
| `useForegroundService` | `true` | Запускать `PultForegroundService` вместе с сессией. |
| `foregroundService` | значения по умолчанию | Канал `pult-sdk`, заголовок `Pult`, текст `Remote management is active`, id `7101`. |
| `notificationTitle` / `notificationText` | `null` | Свой текст foreground-уведомления. |
| `autoRestart` | `true` | Сохранить сессию и восстановить её после смерти процесса, перезагрузки или обновления пакета. |
| `showPermissionPrompts` | `false` | SDK сам не открывает экраны разрешений при запуске. |
| `autoEnableWirelessAdb` | `true` | По возможности поднимает локальный Wireless ADB, если платформа это позволяет. |
| `localAdbHost` / `localAdbPort` | `127.0.0.1` / `5555` | Локальная точка ADB. |
| `encryptionKey` | `null` | Необязательный ключ полезной нагрузки. |

`ConsentPolicy.HOST_CALLBACK` спрашивает хост о каждом действии, которому нужно согласие. `ConsentPolicy.AUTO_ALLOW_SAFE` сразу выполняет безопасный набор действий SDK и спрашивает только о чувствительных, если задан `onConsentRequired`. Согласие на саму сессию хост всё равно собирает до `connect`.

`serverUrl` должен начинаться с `http://` или `https://`. Для любой панели вне локальной машины используйте HTTPS.

## Фоновая устойчивость и работа без сети

`PultSDK.connect()` поднимает сессию, монитор сети и (по умолчанию) foreground-сервис. `PultInitProvider` восстанавливает сохранённую сессию при старте процесса. Для путей ниже дополнительный код не нужен.

### `PultForegroundService`

Если `useForegroundService` включён, SDK стартует `PultForegroundService` (`foregroundServiceType="dataSync"`). Постоянное уведомление использует канал `pult-sdk` и текст по умолчанию `Remote management is active`. На Android 13+ выдайте `POST_NOTIFICATIONS`, если уведомление должно быть видно.

Если задачу смахивают и включён `autoRestart`, сервис планирует перезапуск. `PultSDK.disconnect()` останавливает сервис.

### Watchdog keep-alive (`PultWatchdogJob`)

В опубликованном AAR 1.3.0 keep-alive watchdog реализован классом `PultWatchdogJob` — это persisted `JobService`. `PultRestart.scheduleJob()` ставит задачу с id `7104`, минимальной задержкой 5 секунд и крайним сроком 30 секунд.

Когда задача запускается, она вызывает `PultSDK.restore(context)`, если в `PultConnectionStore` ещё стоит `autoConnect`. Тот же путь восстановления срабатывает из:

- `PultInitProvider` при старте процесса
- `PultBootReceiver` по `BOOT_COMPLETED` и `MY_PACKAGE_REPLACED`
- `PultForegroundService`, если сессия оборвалась, пока сервис был жив

`PultSDK.disconnect()` очищает сессию и отключает восстановление.

### Поведение без сети (`PultAndroidNetworkMonitor`)

`PultAndroidNetworkMonitor` регистрирует `ConnectivityManager.NetworkCallback`:

- **`onLost` / нет validated-сети** → воркер опроса полностью паркуется: нет таймеров, запросов и пробуждений, поэтому в офлайне расход батареи фактически **нулевой**.
- **`onAvailable`** → воркер просыпается **сразу**, без оставшейся задержки backoff, и возобновляет heartbeat и long-poll команд.
- Команды, поставленные в панели, пока устройство было офлайн, доставляются после переподключения.

Дополнительный код не нужен — монитор стартует вместе с `PultSDK.connect()`.

Сеть считается пригодной, когда она validated (`NET_CAPABILITY_VALIDATED`). Captive portal и режим полёта держат воркер на парковке, пока не вернётся validated-сеть.

### Уровни здоровья: `PultSDK.diagnose()` и `PultSDK.can()`

`diagnose(context)` возвращает `DiagnosticsReport`:

- `sdkVersion` (`1.3.0`)
- `androidSdkInt`
- `oem` (`miui`, `one_ui` или `stock`)
- `capabilities` — список `CapabilityState`
- `overall` — `Tier.FULL`, `Tier.DEGRADED` или `Tier.UNAVAILABLE`

`can(context, capability)` возвращает один `CapabilityState`: `available`, `tier`, `reason`, `fixHint`, `checkedAtMs`.

| `Capability` | Что проверяется |
|---|---|
| `ACCESSIBILITY` | Включён ли сервис спецвозможностей Пульта |
| `NOTIFICATION_LISTENER` | Выдан ли доступ к уведомлениям |
| `READ_SMS` | Runtime-разрешение `READ_SMS` |
| `FOREGROUND_SERVICE` | Запущен ли foreground-сервис |
| `WIRELESS_DEBUG` | Беспроводная отладка и доступность локального ADB |
| `MDNS_DISCOVERY` | Обнаружение mDNS (Android 11+) |
| `LOCATION` | Разрешение геолокации для необязательной карточки карты |
| `BATTERY_UNRESTRICTED` | Приложение исключено из оптимизации батареи |
| `OVERLAY_NONE` | В манифесте хоста нет `SYSTEM_ALERT_WINDOW` |

К каждой неуспешной проверке прилагается `fixHint` с учётом прошивки. Xiaomi / Redmi / POCO ведут в экономию батареи MIUI и автозапуск. Samsung — в неограниченную батарею One UI. Остальные устройства получают стандартный путь Android.

`report.toJson()` и `report.compactCaps()` пригодятся, если снимок нужно записать в лог или отправить на сервер.

### ACK команд и дедупликация

У каждой команды панели есть `commandId`. Клиент хранит постоянное кольцо на **256 записей** (`CommandLedger` + `PrefsCommandLedgerStore`):

| ACK | Смысл |
|---|---|
| `ACK_OK` | Команда выполнена, результат отправлен |
| `ACK_DUP` | Этот `commandId` уже выполнялся; клиент повторяет сохранённый результат и действие заново не запускает |
| `NACK_FATAL` | Постоянный отказ (`permission_missing`, заблокированное действие, отказ в согласии и т.п.) |
| `NACK_RETRYABLE` | Временный отказ; панель может повторить команду |

Результат уходит в `POST /api/device/commands/{id}/result`. Повторная доставка после переподключения или перезапуска процесса безопасна: журнал переживает смерть процесса.

## Опциональная настройка через ADB (только свои устройства)

Эти выдачи предназначены для лабораторных устройств и эмуляторов под вашим контролем. После сессии отзовите их.

```bash
# Разрешить приложению менять secure settings (например, для тестовой автоматизации)
adb shell pm grant <your.package> android.permission.WRITE_SECURE_SETTINGS

# Исключить приложение из Doze, чтобы воркер не откладывался на длинных тестах
adb shell dumpsys deviceidle whitelist +<your.package>

# Включить NotificationListener SDK (или выдать доступ в Настройки → Доступ к уведомлениям)
adb shell cmd notification allow_listener <your.package>/bot.grok.pult.PultNotificationListenerService
```

Спецвозможности, если тесту нужна автоматизация UI:

```bash
adb shell settings put secure enabled_accessibility_services \
  <your.package>/bot.grok.pult.PultAccessibilityService
adb shell settings put secure accessibility_enabled 1
```

Отзыв после работы:

```bash
adb shell pm revoke <your.package> android.permission.WRITE_SECURE_SETTINGS
adb shell dumpsys deviceidle whitelist -<your.package>
adb shell cmd notification disallow_listener <your.package>/bot.grok.pult.PultNotificationListenerService
adb shell settings put secure enabled_accessibility_services ""
adb shell settings put secure accessibility_enabled 0
```

`WRITE_SECURE_SETTINGS` — привилегированное разрешение. `pm grant` работает на своих устройствах и эмуляторах с отладкой по USB. Обычная установка из магазина его не выдаёт.

## Устранение неполадок

| Симптом | Что проверить |
|---|---|
| Устройство так и не становится онлайн | Токен совпадает с устройством в панели; `serverUrl` доступен с телефона; есть `INTERNET`; `PultSDK.connect` вызван после согласия; `PultSDK.status()` равен `CONNECTED`. |
| Устройство мигает офлайн | Heartbeat должен приходить хотя бы раз в 45 секунд. Процесс жив, foreground-сервис запущен, политика батареи OEM — без ограничений (`PultSDK.can(..., BATTERY_UNRESTRICTED)`). |
| `AUTH_FAILED` | Токен отозвали или сменили. Выпустите новый токен в панели и подключитесь снова. |
| Команды остаются в очереди | Устройство офлайн или на парковке. Верните validated-сеть: монитор будит воркер по `onAvailable`. |
| Повторные результаты команд | Ожидаемо после переподключения: журнал на 256 записей отвечает `ACK_DUP` и не выполняет действие снова. |
| `diagnose()` показывает `DEGRADED` | Прочитайте `CapabilityState.fixHint` у каждой проверки. Частые причины: выключены спецвозможности, нет доступа к уведомлениям, включена оптимизация батареи, выключена беспроводная отладка. |
| Нет foreground-уведомления | На API 33+ выдайте `POST_NOTIFICATIONS`. Убедитесь, что `useForegroundService` включён. |
| Сессия пропадает после смахивания | Оставьте `autoRestart`, чтобы `PultWatchdogJob` и `PultForegroundService` могли восстановить сессию. Агрессивные убийцы процессов у OEM всё равно требуют исключения из оптимизации батареи. |
| `ClassNotFoundException` для типов Kotlin | Добавьте `kotlin-stdlib` в Java-модуль. Локальный AAR через `files(...)` транзитивные зависимости не приносит. |
| Gradle не находит `bot.grok:pult-sdk-android:1.3.0` | Выполните `publishToMavenLocal` в проекте SDK и добавьте `mavenLocal()` в список репозиториев. Для скачанного AAR используйте вариант A. |
| Не совпала контрольная сумма | Скачайте артефакт релиза заново. Ожидаемый SHA-256: `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`. |
| Cleartext HTTP к локальной панели | В рабочей среде используйте HTTPS. Для отладочной панели в LAN включайте cleartext только в debug-сборке. |
| Не работают команды уведомлений или UI | Выдайте доступ к уведомлениям / спецвозможностям в системных настройках либо команды ADB выше на своём устройстве. |

Полезные логи: `adb logcat -s PultSDK PultClient PultForegroundService PultWatchdogJob`.

## Вне области

Это руководство описывает **подключение `pult-sdk-android-release.aar` через Gradle** в Android-приложение, которое вы собираете сами.

Патчинг бинарного APK и встраивание SDK в сторонние APK в этот документ не входят. Подключайте AAR из Gradle-файлов модуля приложения, поставляйте хост под своим контролем и не кладите учётные данные панели в образ устройства, кроме выданного вами токена конкретного устройства.

## См. также

- [README на русском](../README.ru.md) · [README](../README.md)
- [Политика безопасности](../SECURITY.md)
- [Исходный Java-клиент](../sdk/android/README.md) для примера и CI-harness в этом репозитории
- Живая панель: [https://pult-rm.apps.grok.bot](https://pult-rm.apps.grok.bot)
