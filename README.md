# Пульт

Панель удалённого управления телефоном. Владелец входит как `owner` с паролем панели. Другие аккаунты создаёт только вошедший владелец. Каждый аккаунт видит только свои телефоны. Устройства подключаются bearer-токеном.

## Способы подключения

- Android через Termux и Termux:API: `companion/pult_agent.py`
- Android через встраиваемый SDK: `sdk/android/PultClient.java`
- Android без Termux через ADB host: `companion/bridge_agent.py`
- iOS через IDB: тот же `bridge_agent.py`

Облачный сервер обычно не видит USB-телефоны. Мост запускается на компьютере владельца. Если на машине панели есть `adb` или `idb`, вкладка «Подключить» может найти локальные цели.

## Локальный запуск

```bash
npm install
npm run dev
```

Локальный пароль задаётся `PULT_LOCAL_PANEL_PASSWORD`. На опубликованном хосте используется `PULT_PANEL_PASSWORD`.

## Проверки

```bash
npm run test:e2e
```

На Linux без эмулятора набор `scripts/e2e-scenarios.mjs` гоняет CLI-harness для `adb`/`idb`, Termux по API 28/31/34/35 и JVM-клиент SDK. Реальные симуляторы запускает workflow `.github/workflows/emulator-e2e.yml`: Actions → emulator-e2e → Run workflow. Секреты репозитория не нужны: job сам поднимает Пульт и задаёт локальный пароль.
