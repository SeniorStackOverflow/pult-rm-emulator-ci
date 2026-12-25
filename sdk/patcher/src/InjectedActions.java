package dev.pult.sdk;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Unified actions for Pult injected SDK:
 *   - Primary (when user authorizes Shizuku): ADB-level (uid 2000) without root
 *     -> screencap, pm install -r -S, am force-stop, pm list packages, shell, fs access
 *   - Automatic fallback (without Shizuku): full standard Android APIs
 *     -> launch_app, list_apps, DecorView screenshot, vibrate, notify, open_url,
 *        clipboard_get/set, file_list/download/upload, app-uid shell (gated)
 */
public final class InjectedActions implements PultActions {

    private static final int FLAG_ACTIVITY_NEW_TASK = 0x10000000;
    private static final long SHELL_TIMEOUT_SECONDS = 30L;
    private static final int FILE_LIST_LIMIT = 200;
    private static final int MAX_TRANSFER_BYTES = 6 * 1024 * 1024;
    private static final int MAX_INSTALL_BYTES = 50 * 1024 * 1024;
    private static final Pattern SAFE_PKG = Pattern.compile("^[a-zA-Z0-9._]{2,160}$");
    private static final String NOTIF_CHANNEL_ID = "pult_channel";

    private volatile PultClient client;

    public void setClient(PultClient client) {
        this.client = client;
    }

    public PultResult execute(String type, String payloadJson) throws Exception {
        if ("ping".equals(type)) {
            if (ShizukuBridge.isReady()) {
                return PultResult.ok("pong injected (shizuku uid=" + ShizukuBridge.getServerUid() + ")");
            }
            return PultResult.ok("pong injected");
        }
        if ("shizuku_status".equals(type)) {
            return PultResult.ok(ShizukuBridge.statusSummary());
        }
        if ("shizuku_request".equals(type)) {
            if (!ShizukuBridge.isConnected()) {
                return PultResult.fail(ShizukuBridge.statusSummary());
            }
            if (ShizukuBridge.isReady()) {
                return PultResult.ok("Shizuku уже активен (uid=" + ShizukuBridge.getServerUid() + ")");
            }
            boolean sent = ShizukuBridge.requestPermission();
            return sent
                    ? PultResult.ok("Запрос доступа Shizuku отправлен — подтвердите на экране телефона")
                    : PultResult.fail("Не удалось отправить запрос разрешения Shizuku");
        }
        if ("shell".equals(type)) {
            if (!Config.ALLOW_SHELL) return PultResult.fail("shell disabled (rebuild with --allow-shell)");
            return shell(strOf(payloadJson, "command"));
        }
        if ("list_apps".equals(type)) return listApps();
        if ("launch_app".equals(type)) return launchApp(strOf(payloadJson, "app"));
        if ("terminate_app".equals(type)) return terminateApp(strOf(payloadJson, "app"));
        if ("screenshot".equals(type)) return screenshot();
        if ("install_app".equals(type)) return installApp(payloadJson);
        if ("vibrate".equals(type)) return vibrate(PultClient.jsonInt(payloadJson, "durationMs", 400));
        if ("notify".equals(type)) return notifyUser(strOf(payloadJson, "title"), strOf(payloadJson, "body"));
        if ("open_url".equals(type)) return openUrl(strOf(payloadJson, "url"));
        if ("clipboard_get".equals(type)) return clipboardGet();
        if ("clipboard_set".equals(type)) return clipboardSet(strOf(payloadJson, "text"));
        if ("file_list".equals(type)) return fileList(strOf(payloadJson, "path"));
        if ("file_download".equals(type)) return fileDownload(strOf(payloadJson, "path"));
        if ("file_upload".equals(type)) return fileUpload(strOf(payloadJson, "fileId"), strOf(payloadJson, "path"));
        return PultResult.fail("unsupported: " + type);
    }

    private static String strOf(String payloadJson, String key) {
        if (payloadJson == null) return null;
        String value = PultClient.jsonString(payloadJson, key);
        return value == null ? null : value;
    }

    private static Object currentApplication() {
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            return at.getMethod("currentApplication").invoke(null);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String packageName() {
        try {
            Object app = currentApplication();
            if (app == null) return "unknown";
            Object name = app.getClass().getMethod("getPackageName").invoke(app);
            return String.valueOf(name);
        } catch (Throwable ignored) {
            return "unknown";
        }
    }

    private static PultResult shell(String command) {
        if (command == null || command.trim().isEmpty()) return PultResult.fail("empty command");
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"sh", "-c", command}, SHELL_TIMEOUT_SECONDS);
                return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
            } catch (Throwable ignored) {
                // fallback to app-uid shell below
            }
        }
        Process process = null;
        try {
            process = Runtime.getRuntime().exec(new String[]{"sh", "-c", command});
            final Process p = process;
            StringBuilder out = new StringBuilder();
            StringBuilder err = new StringBuilder();
            Thread tOut = reader(p.getInputStream(), out);
            Thread tErr = reader(p.getErrorStream(), err);
            boolean finished = p.waitFor(SHELL_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (!finished) {
                p.destroyForcibly();
                tOut.join(1000);
                tErr.join(1000);
                return new PultResult(124, out.toString(), err.toString() + "\n[timeout 30s]", "{}");
            }
            int code = p.exitValue();
            tOut.join(2000);
            tErr.join(2000);
            return new PultResult(code, out.toString(), err.toString(), "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        } finally {
            if (process != null) process.destroy();
        }
    }

    private static Thread reader(final InputStream in, final StringBuilder sink) {
        Thread thread = new Thread(new Runnable() {
            public void run() {
                try {
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = in.read(buf)) >= 0) sink.append(new String(buf, 0, n, "UTF-8"));
                } catch (Throwable ignored) {
                }
            }
        });
        thread.setDaemon(true);
        thread.start();
        return thread;
    }

    private static PultResult listApps() {
        String self = packageName();
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"pm", "list", "packages", "-3"}, 15);
                String text = res.stdoutText();
                if (res.exitCode == 0 && text.contains("package:")) {
                    StringBuilder sb = new StringBuilder();
                    boolean hasSelf = false;
                    String[] lines = text.split("\\r?\\n");
                    List<String> pkgs = new ArrayList<String>();
                    for (int i = 0; i < lines.length; i++) {
                        String line = lines[i].trim();
                        if (line.startsWith("package:")) {
                            String pkg = line.substring(8).trim();
                            if (!pkg.isEmpty()) {
                                pkgs.add(pkg);
                                if (pkg.equals(self)) hasSelf = true;
                            }
                        }
                    }
                    if (!hasSelf && !"unknown".equals(self)) pkgs.add(self);
                    Collections.sort(pkgs);
                    for (int i = 0; i < pkgs.size(); i++) {
                        sb.append(pkgs.get(i)).append('\n');
                    }
                    if (sb.length() > 0) return PultResult.ok(sb.toString().trim());
                }
            } catch (Throwable ignored) {
            }
        }
        try {
            Object app = currentApplication();
            if (app != null) {
                Object pm = app.getClass().getMethod("getPackageManager").invoke(app);
                if (pm != null) {
                    Object listObj = pm.getClass().getMethod("getInstalledApplications", int.class)
                            .invoke(pm, Integer.valueOf(0));
                    if (listObj instanceof List) {
                        List<?> apps = (List<?>) listObj;
                        List<String> pkgs = new ArrayList<String>();
                        boolean hasSelf = false;
                        for (int i = 0; i < apps.size(); i++) {
                            Object info = apps.get(i);
                            if (info == null) continue;
                            Field f = info.getClass().getField("packageName");
                            Object pn = f.get(info);
                            if (pn != null) {
                                String s = String.valueOf(pn);
                                pkgs.add(s);
                                if (s.equals(self)) hasSelf = true;
                            }
                        }
                        if (!hasSelf && !"unknown".equals(self)) pkgs.add(self);
                        Collections.sort(pkgs);
                        StringBuilder sb = new StringBuilder();
                        int max = Math.min(pkgs.size(), 300);
                        for (int i = 0; i < max; i++) {
                            sb.append(pkgs.get(i)).append('\n');
                        }
                        if (sb.length() > 0) return PultResult.ok(sb.toString().trim());
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return PultResult.ok(self);
    }

    private static PultResult launchApp(String appPkg) {
        if (appPkg == null || appPkg.trim().isEmpty()) return PultResult.fail("empty app package");
        String pkg = appPkg.trim();
        if (!SAFE_PKG.matcher(pkg).matches()) return PultResult.fail("invalid package name");
        try {
            Object app = currentApplication();
            if (app != null) {
                Object pm = app.getClass().getMethod("getPackageManager").invoke(app);
                if (pm != null) {
                    Object intent = pm.getClass().getMethod("getLaunchIntentForPackage", String.class).invoke(pm, pkg);
                    if (intent != null) {
                        Class<?> intentClass = Class.forName("android.content.Intent");
                        intentClass.getMethod("addFlags", int.class).invoke(intent, Integer.valueOf(FLAG_ACTIVITY_NEW_TASK));
                        app.getClass().getMethod("startActivity", intentClass).invoke(app, intent);
                        return PultResult.ok("launched " + pkg);
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"}, 15);
                return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
            } catch (Throwable error) {
                return PultResult.fail(String.valueOf(error));
            }
        }
        return PultResult.fail("app not found or background launch restricted: " + pkg);
    }

    private static PultResult terminateApp(String appPkg) {
        if (appPkg == null || appPkg.trim().isEmpty()) return PultResult.fail("empty app package");
        String pkg = appPkg.trim();
        if (!SAFE_PKG.matcher(pkg).matches()) return PultResult.fail("invalid package name");
        if (!ShizukuBridge.isReady()) {
            return PultResult.fail("force-stop требует Shizuku (уровень ADB без root). Запустите Shizuku и выдайте доступ.");
        }
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(new String[]{"am", "force-stop", pkg}, 15);
            if (res.exitCode == 0) return PultResult.ok("stopped " + pkg);
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private PultResult screenshot() {
        PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");

        // Primary: full system screenshot via Shizuku screencap -p
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execBytes(new String[]{"screencap", "-p"}, 15);
                byte[] png = res.stdout;
                if (res.exitCode == 0 && isPng(png)) {
                    String fileId = c.uploadFile("screen.png", "image/png", png);
                    return new PultResult(0, "screenshot (shizuku, " + png.length + " B)", "",
                            "{\"fileId\":\"" + PultClient.escape(fileId) + "\"}");
                }
            } catch (Throwable error) {
                // fall through to in-app fallback
            }
        }

        // Fallback: in-app DecorView capture when the host Activity is in foreground
        final AtomicReference<byte[]> pngRef = new AtomicReference<byte[]>(null);
        final AtomicReference<String> errRef = new AtomicReference<String>(null);
        PultResult mainRes = runOnMain(new Runnable() {
            public void run() {
                try {
                    Object activity = currentResumedActivity();
                    if (activity == null) {
                        errRef.set("Скриншот всего экрана требует Shizuku. Без Shizuku снимок окна доступен только пока приложение открыто.");
                        return;
                    }
                    Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                    Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                    int w = ((Integer) decor.getClass().getMethod("getWidth").invoke(decor)).intValue();
                    int h = ((Integer) decor.getClass().getMethod("getHeight").invoke(decor)).intValue();
                    if (w <= 0 || h <= 0) {
                        errRef.set("window size unavailable");
                        return;
                    }
                    Class<?> bmpClass = Class.forName("android.graphics.Bitmap");
                    Class<?> cfgClass = Class.forName("android.graphics.Bitmap$Config");
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    Object argb = Enum.valueOf((Class<Enum>) cfgClass, "ARGB_8888");
                    Object bitmap = bmpClass.getMethod("createBitmap", int.class, int.class, cfgClass)
                            .invoke(null, Integer.valueOf(w), Integer.valueOf(h), argb);
                    Class<?> canvasClass = Class.forName("android.graphics.Canvas");
                    Object canvas = canvasClass.getConstructor(bmpClass).newInstance(bitmap);
                    decor.getClass().getMethod("draw", canvasClass).invoke(decor, canvas);
                    Class<?> fmtClass = Class.forName("android.graphics.Bitmap$CompressFormat");
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    Object pngFmt = Enum.valueOf((Class<Enum>) fmtClass, "PNG");
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                            .invoke(bitmap, pngFmt, Integer.valueOf(90), bos);
                    bmpClass.getMethod("recycle").invoke(bitmap);
                    pngRef.set(bos.toByteArray());
                } catch (Throwable t) {
                    errRef.set(String.valueOf(t));
                }
            }
        });
        if (mainRes.exitCode != 0) return mainRes;
        if (errRef.get() != null) return PultResult.fail(errRef.get());
        byte[] png = pngRef.get();
        if (png == null || png.length == 0) return PultResult.fail("empty screenshot");
        try {
            String fileId = c.uploadFile("screen-app.png", "image/png", png);
            return new PultResult(0, "screenshot (app window, " + png.length + " B)", "",
                    "{\"fileId\":\"" + PultClient.escape(fileId) + "\"}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static boolean isPng(byte[] data) {
        return data != null && data.length > 8
                && (data[0] & 0xff) == 0x89
                && data[1] == 0x50
                && data[2] == 0x4E
                && data[3] == 0x47;
    }

    private static Object currentResumedActivity() {
        try {
            Class<?> atClass = Class.forName("android.app.ActivityThread");
            Object thread = atClass.getMethod("currentActivityThread").invoke(null);
            if (thread == null) return null;
            Field mActivities = atClass.getDeclaredField("mActivities");
            mActivities.setAccessible(true);
            Object mapObj = mActivities.get(thread);
            if (!(mapObj instanceof Map)) return null;
            Map<?, ?> map = (Map<?, ?>) mapObj;
            for (Object record : map.values()) {
                if (record == null) continue;
                Field pausedField = record.getClass().getDeclaredField("paused");
                pausedField.setAccessible(true);
                if (!pausedField.getBoolean(record)) {
                    Field actField = record.getClass().getDeclaredField("activity");
                    actField.setAccessible(true);
                    return actField.get(record);
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private PultResult installApp(String payloadJson) {
        if (!ShizukuBridge.isReady()) {
            return PultResult.fail("Тихая установка APK требует Shizuku (уровень ADB без root). Запустите Shizuku и выдайте доступ.");
        }
        PultClient c = this.client;
        String fileId = strOf(payloadJson, "fileId");
        String url = strOf(payloadJson, "url");
        byte[] apkBytes;
        try {
            if (fileId != null && !fileId.trim().isEmpty()) {
                if (c == null) return PultResult.fail("client not initialized");
                apkBytes = c.downloadFile(fileId.trim());
            } else if (url != null && !url.trim().isEmpty()) {
                apkBytes = fetchHttpBytes(url.trim(), MAX_INSTALL_BYTES);
            } else {
                return PultResult.fail("Укажите fileId или url APK");
            }
            if (apkBytes == null || apkBytes.length < 4) return PultResult.fail("пустой APK");
            // Stream directly into `pm install -r -S <size>` over Binder pipe (no SELinux file sharing issues!)
            ShizukuBridge.ExecResult res = ShizukuBridge.execWithStdin(
                    new String[]{"pm", "install", "-r", "-S", String.valueOf(apkBytes.length)},
                    apkBytes,
                    90);
            if (res.exitCode == 0) return PultResult.ok(res.stdoutText().trim());
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static byte[] fetchHttpBytes(String rawUrl, int maxBytes) throws Exception {
        String lower = rawUrl.toLowerCase();
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            throw new IllegalArgumentException("only http:// or https:// urls are allowed");
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(rawUrl).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(45000);
            conn.setInstanceFollowRedirects(true);
            int code = conn.getResponseCode();
            if (code >= 400) throw new IllegalStateException("HTTP " + code);
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) throw new IllegalStateException("APK exceeds size limit");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static PultResult vibrate(int durationMs) {
        int ms = Math.max(50, Math.min(5000, durationMs));
        try {
            Object app = currentApplication();
            if (app == null) return PultResult.fail("application context unavailable");
            Object vib = app.getClass().getMethod("getSystemService", String.class).invoke(app, "vibrator");
            if (vib == null) return PultResult.fail("vibrator unavailable");
            try {
                Class<?> effClass = Class.forName("android.os.VibrationEffect");
                Object eff = effClass.getMethod("createOneShot", long.class, int.class)
                        .invoke(null, Long.valueOf(ms), Integer.valueOf(-1));
                vib.getClass().getMethod("vibrate", effClass).invoke(vib, eff);
            } catch (Throwable ignored) {
                vib.getClass().getMethod("vibrate", long.class).invoke(vib, Long.valueOf(ms));
            }
            return PultResult.ok("vibrated " + ms + "ms");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult notifyUser(String title, String body) {
        String safeTitle = (title == null || title.trim().isEmpty()) ? "Пульт" : title.trim();
        String safeBody = body == null ? "" : body.trim();
        if (safeBody.isEmpty()) return PultResult.fail("empty notification body");
        try {
            Object app = currentApplication();
            if (app == null) return PultResult.fail("application context unavailable");
            Object nm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "notification");
            if (nm == null) return PultResult.fail("notification service unavailable");
            try {
                Class<?> chClass = Class.forName("android.app.NotificationChannel");
                Object ch = chClass.getConstructor(String.class, CharSequence.class, int.class)
                        .newInstance(NOTIF_CHANNEL_ID, "Пульт", Integer.valueOf(3));
                nm.getClass().getMethod("createNotificationChannel", chClass).invoke(nm, ch);
            } catch (Throwable ignored) {
            }
            Class<?> ctxClass = Class.forName("android.content.Context");
            Class<?> builderClass = Class.forName("android.app.Notification$Builder");
            Object builder;
            try {
                builder = builderClass.getConstructor(ctxClass, String.class).newInstance(app, NOTIF_CHANNEL_ID);
            } catch (Throwable ignored) {
                builder = builderClass.getConstructor(ctxClass).newInstance(app);
            }
            builderClass.getMethod("setContentTitle", CharSequence.class).invoke(builder, safeTitle);
            builderClass.getMethod("setContentText", CharSequence.class).invoke(builder, safeBody);
            int smallIcon = 17301651; // android.R.drawable.ic_dialog_info
            builderClass.getMethod("setSmallIcon", int.class).invoke(builder, Integer.valueOf(smallIcon));
            builderClass.getMethod("setAutoCancel", boolean.class).invoke(builder, Boolean.TRUE);
            Object notif = builderClass.getMethod("build").invoke(builder);
            Class<?> notifClass = Class.forName("android.app.Notification");
            int notifId = (int) (System.currentTimeMillis() & 0x7fff);
            nm.getClass().getMethod("notify", int.class, notifClass).invoke(nm, Integer.valueOf(notifId), notif);
            return PultResult.ok("notification sent");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult openUrl(String url) {
        if (url == null) return PultResult.fail("empty url");
        String trimmed = url.trim();
        String lower = trimmed.toLowerCase();
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            return PultResult.fail("only http:// or https:// urls are allowed");
        }
        try {
            Object app = currentApplication();
            if (app == null) return PultResult.fail("application context unavailable");
            Class<?> uriClass = Class.forName("android.net.Uri");
            Object uri = uriClass.getMethod("parse", String.class).invoke(null, trimmed);
            Class<?> intentClass = Class.forName("android.content.Intent");
            Constructor<?> ctor = intentClass.getConstructor(String.class, uriClass);
            Object intent = ctor.newInstance("android.intent.action.VIEW", uri);
            intentClass.getMethod("addFlags", int.class).invoke(intent, Integer.valueOf(FLAG_ACTIVITY_NEW_TASK));
            app.getClass().getMethod("startActivity", intentClass).invoke(app, intent);
            return PultResult.ok("opened " + trimmed);
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult runOnMain(final Runnable task) {
        try {
            Class<?> looperClass = Class.forName("android.os.Looper");
            Object mainLooper = looperClass.getMethod("getMainLooper").invoke(null);
            if (mainLooper == null) return PultResult.fail("main looper unavailable");
            Class<?> handlerClass = Class.forName("android.os.Handler");
            Object handler = handlerClass.getConstructor(looperClass).newInstance(mainLooper);
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicReference<Throwable> errRef = new AtomicReference<Throwable>(null);
            Runnable wrapped = new Runnable() {
                public void run() {
                    try {
                        task.run();
                    } catch (Throwable t) {
                        errRef.set(t);
                    } finally {
                        latch.countDown();
                    }
                }
            };
            handlerClass.getMethod("post", Runnable.class).invoke(handler, wrapped);
            if (!latch.await(3L, TimeUnit.SECONDS)) {
                return PultResult.fail("main looper timeout");
            }
            if (errRef.get() != null) {
                return PultResult.fail(String.valueOf(errRef.get()));
            }
            return PultResult.ok("");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult clipboardGet() {
        final Object app = currentApplication();
        if (app == null) return PultResult.fail("application context unavailable");
        final AtomicReference<String> valueRef = new AtomicReference<String>("");
        final AtomicReference<String> errRef = new AtomicReference<String>(null);
        PultResult runRes = runOnMain(new Runnable() {
            public void run() {
                try {
                    Method getSvc = app.getClass().getMethod("getSystemService", String.class);
                    Object cm = getSvc.invoke(app, "clipboard");
                    if (cm == null) {
                        errRef.set("clipboard service unavailable");
                        return;
                    }
                    Object clip = cm.getClass().getMethod("getPrimaryClip").invoke(cm);
                    if (clip == null) {
                        valueRef.set("");
                        return;
                    }
                    Object countObj = clip.getClass().getMethod("getItemCount").invoke(clip);
                    int count = countObj instanceof Integer ? ((Integer) countObj).intValue() : 0;
                    if (count <= 0) {
                        valueRef.set("");
                        return;
                    }
                    Object item = clip.getClass().getMethod("getItemAt", int.class).invoke(clip, Integer.valueOf(0));
                    if (item == null) {
                        valueRef.set("");
                        return;
                    }
                    Class<?> contextClass = Class.forName("android.content.Context");
                    Object text = item.getClass().getMethod("coerceToText", contextClass).invoke(item, app);
                    valueRef.set(text == null ? "" : String.valueOf(text));
                } catch (Throwable t) {
                    errRef.set(String.valueOf(t));
                }
            }
        });
        if (runRes.exitCode != 0) return runRes;
        if (errRef.get() != null) return PultResult.fail(errRef.get());
        return PultResult.ok(valueRef.get());
    }

    private static PultResult clipboardSet(final String text) {
        if (text == null) return PultResult.fail("empty text");
        final Object app = currentApplication();
        if (app == null) return PultResult.fail("application context unavailable");
        final AtomicReference<String> errRef = new AtomicReference<String>(null);
        PultResult runRes = runOnMain(new Runnable() {
            public void run() {
                try {
                    Method getSvc = app.getClass().getMethod("getSystemService", String.class);
                    Object cm = getSvc.invoke(app, "clipboard");
                    if (cm == null) {
                        errRef.set("clipboard service unavailable");
                        return;
                    }
                    Class<?> clipDataClass = Class.forName("android.content.ClipData");
                    Object clip = clipDataClass
                            .getMethod("newPlainText", CharSequence.class, CharSequence.class)
                            .invoke(null, "pult", text);
                    cm.getClass().getMethod("setPrimaryClip", clipDataClass).invoke(cm, clip);
                } catch (Throwable t) {
                    errRef.set(String.valueOf(t));
                }
            }
        });
        if (runRes.exitCode != 0) return runRes;
        if (errRef.get() != null) return PultResult.fail(errRef.get());
        return PultResult.ok("copied");
    }

    private static File resolveTargetFile(String rawPath) throws Exception {
        Object app = currentApplication();
        File filesDir = null;
        if (app != null) {
            Object fd = app.getClass().getMethod("getFilesDir").invoke(app);
            if (fd instanceof File) filesDir = (File) fd;
        }
        String req = rawPath == null ? "" : rawPath.trim();
        if (req.isEmpty() || "~".equals(req)) {
            if (filesDir == null) throw new IllegalStateException("filesDir unavailable");
            return filesDir;
        }
        if ("cache".equals(req)) {
            if (app == null) throw new IllegalStateException("application context unavailable");
            Object cd = app.getClass().getMethod("getCacheDir").invoke(app);
            if (!(cd instanceof File)) throw new IllegalStateException("cacheDir unavailable");
            return (File) cd;
        }
        if (req.startsWith("/")) return new File(req);
        if (filesDir == null) throw new IllegalStateException("filesDir unavailable");
        return new File(filesDir, req);
    }

    private static PultResult fileList(String rawPath) {
        try {
            File target = resolveTargetFile(rawPath);
            if (target.exists() && target.isDirectory()) {
                File[] entries = target.listFiles();
                if (entries != null) {
                    Arrays.sort(entries, new Comparator<File>() {
                        public int compare(File a, File b) {
                            if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                            return a.getName().compareToIgnoreCase(b.getName());
                        }
                    });
                    StringBuilder sb = new StringBuilder();
                    sb.append(target.getPath()).append(" (").append(entries.length).append(")\n");
                    int limit = Math.min(entries.length, FILE_LIST_LIMIT);
                    for (int i = 0; i < limit; i++) {
                        File f = entries[i];
                        if (f.isDirectory()) sb.append("[dir] ").append(f.getName()).append("\n");
                        else sb.append("[file ").append(f.length()).append(" B] ").append(f.getName()).append("\n");
                    }
                    if (entries.length > limit) sb.append("... ещё ").append(entries.length - limit).append("\n");
                    return PultResult.ok(sb.toString());
                }
            } else if (target.exists()) {
                return PultResult.ok("[file " + target.length() + " B] " + target.getName());
            }
            if (ShizukuBridge.isReady()) {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"ls", "-la", target.getPath()}, 15);
                return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
            }
            return PultResult.fail(target.exists() ? "cannot read directory: " + target.getPath() : "not found: " + target.getPath());
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private PultResult fileDownload(String rawPath) {
        PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");
        try {
            File target = resolveTargetFile(rawPath);
            byte[] data = null;
            if (target.isFile() && target.canRead()) {
                if (target.length() > MAX_TRANSFER_BYTES) return PultResult.fail("file too large (>6 MB)");
                data = readFileBytes(target, MAX_TRANSFER_BYTES);
            } else if (ShizukuBridge.isReady()) {
                ShizukuBridge.ExecResult res = ShizukuBridge.execBytes(
                        new String[]{"cat", target.getPath()}, 20);
                if (res.exitCode != 0) return new PultResult(res.exitCode, "", res.stderr, "{}");
                data = res.stdout;
            } else {
                return PultResult.fail("cannot read file: " + target.getPath());
            }
            if (data == null || data.length == 0) return PultResult.fail("file is empty");
            if (data.length > MAX_TRANSFER_BYTES) return PultResult.fail("file too large (>6 MB)");
            String fileId = c.uploadFile(target.getName(), "application/octet-stream", data);
            return new PultResult(0, "uploaded " + target.getName() + " (" + data.length + " B)", "",
                    "{\"fileId\":\"" + PultClient.escape(fileId) + "\"}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private PultResult fileUpload(String fileId, String rawPath) {
        PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");
        if (fileId == null || fileId.trim().isEmpty()) return PultResult.fail("missing fileId");
        try {
            byte[] data = c.downloadFile(fileId.trim());
            File target = resolveTargetFile(rawPath);
            File parent = target.getParentFile();
            try {
                if (parent != null && !parent.exists()) parent.mkdirs();
                FileOutputStream fos = new FileOutputStream(target);
                try {
                    fos.write(data);
                    fos.flush();
                } finally {
                    fos.close();
                }
                return PultResult.ok("saved " + target.getPath() + " (" + data.length + " B)");
            } catch (Throwable writeErr) {
                if (ShizukuBridge.isReady()) {
                    ShizukuBridge.ExecResult res = ShizukuBridge.execWithStdin(
                            new String[]{"sh", "-c", "cat > \"$1\"", "_", target.getPath()},
                            data,
                            20);
                    if (res.exitCode == 0) {
                        return PultResult.ok("saved via shizuku: " + target.getPath() + " (" + data.length + " B)");
                    }
                    return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
                }
                throw writeErr;
            }
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static byte[] readFileBytes(File file, int maxBytes) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        FileInputStream fis = new FileInputStream(file);
        try {
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = fis.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) throw new IllegalStateException("file exceeds size limit");
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        } finally {
            fis.close();
        }
    }
}
