<div align="center">

<img src="docs/banner.png" alt="Pult — Android Remote Control & SDK" width="100%" />

[English](README.md) · [Русский](README.ru.md)

[![Release](https://img.shields.io/github/v/release/SeniorStackOverflow/pult-rm-emulator-ci?label=release&color=10B981)](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0)
[![Emulator E2E](https://img.shields.io/badge/CI-Android%20Emulator%20E2E-2088FF?logo=githubactions&logoColor=white)](.github/workflows/emulator-e2e.yml)
![Next.js](https://img.shields.io/badge/Next.js-15.5-000000?logo=nextdotjs)
![Android](https://img.shields.io/badge/Android-SDK%201.3.0-3DDC84?logo=android&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

**Пульт** — собственная панель удалённого управления своими телефонами: веб-панель **pult-rm** на Next.js отправляет команды, показывает события в реальном времени и разделяет устройства по аккаунтам через REST API с bearer-токенами. Телефоны подключаются через headless **pult-sdk-android 1.3.0**, агент в Termux или мост ADB/IDB на компьютере, а весь цикл проверяется end-to-end на настоящих Android-эмуляторах в GitHub Actions.

## Архитектура

```mermaid
flowchart LR
    subgraph Panel["Веб-панель (pult-rm, Next.js + PostgreSQL)"]
        UI[Интерфейс панели<br/>устройства · команды · файлы · события]
        API[REST API<br/>/api/panel/* · /api/device/*]
        SSE[Живой поток<br/>/api/panel/live]
    end
    subgraph Device["Android-устройство (pult-sdk-android 1.3.0)"]
        SDK[PultSDK<br/>long-poll · ACK результатов · дедуп 256 команд]
        ACC[AccessibilityService]
        NL[NotificationListenerService]
        ADB[Локальный Wireless ADB, опционально]
        NET[NetworkCallback<br/>пауза без сети, без расхода батареи]
    end
    BR[Мост-компаньон<br/>companion/bridge_agent.py · ADB/IDB]
    UI <--> API
    API --> SSE --> UI
    SDK <-->|bearer-токен · heartbeat · команды · события| API
    BR <-->|bearer-токен| API
    SDK --- ACC & NL & ADB & NET
```

## Возможности

| Область | Что есть |
|---|---|
| Headless Android SDK 1.3.0 | Release-AAR без Shizuku, без `SYSTEM_ALERT_WINDOW` и без всплывающих запросов разрешений при запуске; Accessibility + NotificationListener + опциональный локальный Wireless ADB |
| Диагностика | `PultSDK.diagnose()` с подсказками под конкретные прошивки и проверка возможностей `PultSDK.can()` |
| Надёжность | Дедупликация последних 256 команд; `ConnectivityManager.NetworkCallback` усыпляет поллинг без сети и мгновенно будит его, когда сеть вернулась |
| Публикация | `maven-publish`, координаты `bot.grok:pult-sdk-android:1.3.0` |
| Встраиваемый Java-клиент | Исходники в [`sdk/android/`](sdk/android) (`PultClient.java`, `PultActions.java`, пример приложения) |
| APK-патчер | Встройка клиента в готовый APK под вашим управлением: [`sdk/patcher/`](sdk/patcher) (хук, INTERNET, пересборка, zipalign, подпись) |
| Компаньоны | Агент для Termux `companion/pult_agent.py`, мост ADB/IDB `companion/bridge_agent.py`, `companion/install.sh` |
| Панель | Приложение Next.js 15 (`src/`): аккаунты создаёт владелец, каждый видит только свои телефоны; миграции PostgreSQL в `migrations/` |
| CI | `.github/workflows/emulator-e2e.yml` гоняет E2E на Android-эмуляторах; `scripts/e2e-*.mjs` и CLI-harness в `tests/harness/` |

> AAR 1.3.0 и демо-APK публикуются бинарниками в релизе; в репозитории — панель, исходный Java-клиент, мосты-компаньоны и CI-harness.

## Быстрый старт

### 1. Панель и тесты локально

```bash
npm install
PULT_LOCAL_PANEL_PASSWORD=change-me npm run dev   # панель на http://localhost:3000
npm run test:e2e                                  # сценарии с harness для adb/idb/Termux
```

На опубликованном хосте пароль панели берётся из `PULT_PANEL_PASSWORD`. Настоящие эмуляторы: **Actions → emulator-e2e → Run workflow** — секреты репозитория не нужны.

### 2. Android SDK и демо-APK

Полное руководство: [Русский](docs/android-sdk.ru.md) · [English](docs/android-sdk.md).

Скачайте из релиза [`demo-apk-v1.3.0`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/tag/demo-apk-v1.3.0):

- [`pult-sdk-android-release.aar`](https://github.com/SeniorStackOverflow/pult-rm-emulator-ci/releases/download/demo-apk-v1.3.0/pult-sdk-android-release.aar) — готовая библиотека (~389 КБ, SHA-256 `aada0b03331540cd9a50a2c4d7e5535535b42bcb923be04f31e2bf2e32e0eba7`)
- `pult-demo-debug.apk` — установка: `adb install pult-demo-debug.apk`

Быстрый старт:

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

После первого heartbeat устройство появится онлайн в [живой панели](https://pult-rm.apps.grok.bot). Перед установкой сверьте SHA-256 из описания релиза.

## Безопасность и законное использование

Пульт предназначен **только для собственных устройств разработчика и авторизованного тестирования**. SDK не запускается без явного согласия пользователя, устройства входят по отзываемым bearer-токенам, а пароль панели на телефон не передаётся. В репозитории нет секретов, токенов и PIN-кодов — учётные данные задаются через переменные окружения.

## Документация

- [Руководство по интеграции Android SDK](docs/android-sdk.ru.md) · [English](docs/android-sdk.md)
- [Политика безопасности](SECURITY.md)

## Лицензия

[MIT](LICENSE) © 2026 Andrei Gomonov
