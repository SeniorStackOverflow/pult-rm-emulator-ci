# Пульт Android SDK

`PultClient` встраивается в Android-приложение разработчика. Клиент ходит в `/api/device/*` с bearer-токеном устройства: heartbeat, long-poll команд, выполнение через `PultActions`, отчёт о результате.

Клиент не стартует без явного согласия. Пароль панели в приложение не передаётся.

## Gradle

Скопируйте `PultClient.java` и `PultActions.java` в модуль приложения, пакет `bot.grok.pult`. Отдельная зависимость не нужна.

```gradle
android {
    defaultConfig {
        minSdk 28
    }
}
```

В `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
```

## Использование

```java
boolean consent = /* пользователь явно разрешил удалённое управление */;
PultClient client = new PultClient(
    "https://pult-rm.apps.grok.bot",
    deviceToken,
    consent,
    new MyActions()
);
client.start();
```

`MyActions.execute` выполняет только те команды, на которые пользователь и разработчик дали разрешение. SMS, буфер обмена, файлы и снимок экрана на Android 10+ ограничены системой: без нужного разрешения и foreground-доступа возвращайте ошибку, а не обходите ограничение.

Остановка: `client.stop()`.

## Ограничения по версиям

- API 28 / Android 9: фоновое выполнение мягче, внешнее хранилище ещё не scoped.
- API 29+: буфер обмена чужого приложения недоступен, если ваше приложение не на переднем плане.
- API 30+: scoped storage, общий `/sdcard` без специального доступа недоступен.
- API 31+: фоновые ограничения жёстче, wireless ADB pairing живёт отдельно от SDK.
- API 34–35: SMS и часть фоновых действий требуют явных разрешений и подходящего foreground service.
