# Пульт Сервер для Android (`PultServer-arm64.apk`)

Автономный Android APK (`dev.pult.server`), который запускает **полноценный сервер веб-панели «Пульт»** прямо на нерутованном устройстве Android (`arm64-v8a`, Android 8–15) **без Termux, без root, без ПК и без проброса портов**. Доступен из **любой точки планеты** по HTTPS.

## Что внутри
- Встроенный Android Bionic **Node.js 24 LTS** (`lib/arm64-v8a/libpultnode.so`) и все его 9 транзитивных `.so` библиотек (`libz1.so`, `libcares.so`, `libsqlite3.so`, `libcrypto4.so`, `libssl4.so`, `libicudata79.so`, `libicuuc79.so`, `libicui18n79.so`, `libc++_shared.so`). Версионные `DT_NEEDED`/`DT_SONAME` пропатчены на месте — симлинки не требуются.
- Встроенный Android Bionic **Cloudflare Tunnel** (`lib/arm64-v8a/libpulttunnel.so`, `cloudflared`): при включённой опции «Доступ из интернета» автоматически поднимает защищённый `https://<...>.trycloudflare.com` туннель по HTTP/2 без аккаунта и без настройки роутера. Также поддерживается свой постоянный токен Cloudflare Zero Trust и фиксированный домен.
- Standalone-сборка Next.js 15 (`PULT_STANDALONE=1 npm run build`) вместе с миграциями, `app.html`, `companion/`, `sdk/android/` и CA-сертификатами.
- Встроенная постоянная база PostgreSQL WASM (`@electric-sql/pglite`), данные сохраняются в `<filesDir>/data/pglite` и не затираются при обновлении бандла.
- Foreground Service с wake lock, автоперезапуском при падениях, случайной генерацией пароля при чистой установке, опцией автозапуска при загрузке устройства и экраном управления (глобальный URL, Wi-Fi URL, пароль, порт, живой журнал).

## Сборка

Требуются JDK 17+ (`JAVA_HOME`), Node.js 20+, Python 3 и скачанные инструменты патчера (`sdk/patcher/tools/{r8.jar,apktool.jar,uber-apk-signer.jar}`):

```bash
npm run build:android-server
```

Готовый подписанный APK появится в `android-server/dist/PultServer-arm64.apk`.

## Установка

1. Установите `PultServer-arm64.apk` на Android-устройство (`arm64-v8a`).
2. Откройте **Пульт Сервер** — при первом запуске сервер распакует бандл, поднимет панель и автоматически откроет глобальный HTTPS-адрес `https://....trycloudflare.com`.
3. Открывайте панель из любой точки мира по глобальному адресу (или локально по Wi-Fi) — логин `owner`, пароль показан в приложении.
4. *(Опционально)* Для постоянного неизменного домена вставьте **Токен Cloudflare** и свой **HTTPS-адрес** в настройках приложения и нажмите «Сохранить и перезапустить».
