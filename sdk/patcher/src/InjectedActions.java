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
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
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
    private static final long MAX_INSTALL_BYTES = 400L * 1024L * 1024L;
    private static final String UPDATE_PREFS = "pult_sdk_prefs";
    private static final String KEY_LAST_UPDATE_BUILD = "last_update_build";
    private static final String KEY_LAST_UPDATE_AT = "last_update_at";
    private static final String UPDATE_CHANNEL_ID = "pult_update_channel";
    private static final int UPDATE_NOTIFICATION_ID = 7005;
    private static final AtomicBoolean updateInFlight = new AtomicBoolean(false);
    private static final AtomicBoolean streamActive = new AtomicBoolean(false);
    private static volatile int streamQuality = 55;
    private static volatile int streamMaxWidth = 540;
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
            if (PultAccessibilityService.isReady()) {
                return PultResult.ok("pong injected (a11y)");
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
        if ("request_permissions".equals(type)) {
            Object app = currentApplication();
            android.content.Context ctx = app instanceof android.content.Context ? (android.content.Context) app : null;
            return PultResult.ok(PultPermissionBootstrap.triggerSetupNow(ctx));
        }
        if ("shell".equals(type)) {
            if (!Config.ALLOW_SHELL) return PultResult.fail("shell disabled (rebuild with --allow-shell)");
            return shell(strOf(payloadJson, "command"));
        }
        if ("list_apps".equals(type)) return listApps();
        if ("launch_app".equals(type)) return launchApp(strOf(payloadJson, "app"));
        if ("terminate_app".equals(type)) return terminateApp(strOf(payloadJson, "app"));
        if ("clear_app_data".equals(type)) {
            return clearAppData(firstNonEmpty(strOf(payloadJson, "app"), strOf(payloadJson, "package")));
        }
        if ("uninstall_app".equals(type)) {
            return uninstallApp(firstNonEmpty(strOf(payloadJson, "app"), strOf(payloadJson, "package")));
        }
        if ("screenshot".equals(type)) return screenshot(payloadJson);
        if ("stream_start".equals(type)) return startLiveStream(payloadJson);
        if ("ui_tree".equals(type)) return uiTree();
        if ("input".equals(type)) return inputCmd(payloadJson);
        if ("install_app".equals(type)) return installApp(payloadJson);
        if ("self_update".equals(type)) {
            String jobId = strOf(payloadJson, "jobId");
            String sdkBuild = strOf(payloadJson, "sdkBuild");
            String downloadPath = firstNonEmpty(strOf(payloadJson, "downloadPath"), "/api/device/update");
            String sha256 = strOf(payloadJson, "sha256");
            long sizeBytes = PultClient.jsonLong(payloadJson, "sizeBytes", 0L);
            boolean force = payloadJson != null && payloadJson.contains("\"force\":true");
            return handleAutoUpdate(jobId, sdkBuild, downloadPath, sha256, sizeBytes, force);
        }
        if ("vibrate".equals(type)) return vibrate(PultClient.jsonInt(payloadJson, "durationMs", 400));
        if ("ring".equals(type)) return ring(PultClient.jsonInt(payloadJson, "durationMs", 4000));
        if ("notify".equals(type)) return notifyUser(strOf(payloadJson, "title"), strOf(payloadJson, "body"));
        if ("notifications_list".equals(type)) return notificationsList();
        if ("open_url".equals(type)) return openUrl(strOf(payloadJson, "url"));
        if ("clipboard_get".equals(type)) return clipboardGet();
        if ("clipboard_set".equals(type)) return clipboardSet(strOf(payloadJson, "text"));
        if ("file_list".equals(type)) return fileList(strOf(payloadJson, "path"));
        if ("file_download".equals(type)) return fileDownload(strOf(payloadJson, "path"));
        if ("file_upload".equals(type)) return fileUpload(strOf(payloadJson, "fileId"), strOf(payloadJson, "path"));
        return PultResult.fail("unsupported: " + type);
    }

    private static String firstNonEmpty(String a, String b) {
        if (a != null && !a.trim().isEmpty()) return a;
        return b;
    }

    private static int clamp(int val, int min, int max) {
        if (val < min) return min;
        if (val > max) return max;
        return val;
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

    private static String appDisplayName() {
        Object app = currentApplication();
        if (app instanceof android.content.Context) {
            return PultPermissionBootstrap.resolveAppName((android.content.Context) app);
        }
        return "приложение";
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

    private static String appsPayloadJson(List<String> pkgs, int limit) {
        int max = Math.min(pkgs.size(), limit);
        StringBuilder sb = new StringBuilder();
        sb.append("{\"count\":").append(max).append(",\"apps\":[");
        for (int i = 0; i < max; i++) {
            if (i > 0) sb.append(',');
            sb.append('"').append(PultClient.escape(pkgs.get(i))).append('"');
        }
        sb.append("]}");
        return sb.toString();
    }

    private static PultResult listApps() {
        String self = packageName();
        Set<String> pkgSet = new LinkedHashSet<String>();
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"pm", "list", "packages", "-3"}, 15);
                String text = res.stdoutText();
                if (res.exitCode == 0 && text.contains("package:")) {
                    String[] lines = text.split("\\r?\\n");
                    for (int i = 0; i < lines.length; i++) {
                        String line = lines[i].trim();
                        if (line.startsWith("package:")) {
                            String pkg = line.substring(8).trim();
                            if (!pkg.isEmpty()) pkgSet.add(pkg);
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        try {
            Object app = currentApplication();
            if (app != null) {
                Object pm = app.getClass().getMethod("getPackageManager").invoke(app);
                if (pm != null) {
                    // Prefer launchable apps (compact list ~20-60 apps instead of 250+ system overlays)
                    try {
                        Class<?> intentClass = Class.forName("android.content.Intent");
                        Object mainIntent = intentClass.getConstructor(String.class)
                                .newInstance("android.intent.action.MAIN");
                        intentClass.getMethod("addCategory", String.class)
                                .invoke(mainIntent, "android.intent.category.LAUNCHER");
                        Object resolvedObj = pm.getClass()
                                .getMethod("queryIntentActivities", intentClass, int.class)
                                .invoke(pm, mainIntent, Integer.valueOf(0));
                        if (resolvedObj instanceof List) {
                            List<?> resolved = (List<?>) resolvedObj;
                            for (int i = 0; i < resolved.size(); i++) {
                                Object ri = resolved.get(i);
                                if (ri == null) continue;
                                Object ai = ri.getClass().getField("activityInfo").get(ri);
                                if (ai == null) continue;
                                Object pn = ai.getClass().getField("packageName").get(ai);
                                if (pn != null) {
                                    String s = String.valueOf(pn).trim();
                                    if (!s.isEmpty()) pkgSet.add(s);
                                }
                            }
                        }
                    } catch (Throwable ignored) {
                    }
                    // Fallback: non-system or launchable apps from getInstalledApplications
                    if (pkgSet.isEmpty() || (pkgSet.size() == 1 && pkgSet.contains(self))) {
                        Object listObj = pm.getClass().getMethod("getInstalledApplications", int.class)
                                .invoke(pm, Integer.valueOf(0));
                        if (listObj instanceof List) {
                            List<?> apps = (List<?>) listObj;
                            for (int i = 0; i < apps.size(); i++) {
                                Object info = apps.get(i);
                                if (info == null) continue;
                                Field f = info.getClass().getField("packageName");
                                Object pn = f.get(info);
                                if (pn == null) continue;
                                String s = String.valueOf(pn).trim();
                                if (s.isEmpty()) continue;
                                int flags = 0;
                                try {
                                    flags = info.getClass().getField("flags").getInt(info);
                                } catch (Throwable ignored) {
                                }
                                boolean isSystem = (flags & 1) != 0; // ApplicationInfo.FLAG_SYSTEM
                                if (!isSystem) {
                                    pkgSet.add(s);
                                }
                            }
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        if (!"unknown".equals(self)) pkgSet.add(self);
        List<String> pkgs = new ArrayList<String>(pkgSet);
        Collections.sort(pkgs);
        StringBuilder sb = new StringBuilder();
        int max = Math.min(pkgs.size(), 300);
        for (int i = 0; i < max; i++) {
            if (i > 0) sb.append('\n');
            sb.append(pkgs.get(i));
        }
        return new PultResult(0, sb.toString(), "", appsPayloadJson(pkgs, max));
    }

    private static PultResult launchApp(String appPkg) {
        if (appPkg == null || appPkg.trim().isEmpty()) return PultResult.fail("empty app package");
        String pkg = appPkg.trim();
        if (!SAFE_PKG.matcher(pkg).matches()) return PultResult.fail("invalid package name");

        // Primary: Shizuku uid-2000 bypasses Android 14/15 Background Activity Launch restrictions
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"}, 15);
                String out = res.stdoutText();
                String combined = out + "\n" + res.stderr;
                if (res.exitCode == 0
                        && !combined.contains("No activities found")
                        && !combined.contains("monkey aborted")) {
                    return PultResult.ok("launched " + pkg + " (shizuku)");
                }
            } catch (Throwable ignored) {
                // fall through to standard Android API
            }
        }

        // Fallback: standard Android API (requires QUERY_ALL_PACKAGES on Android 11+ & SYSTEM_ALERT_WINDOW on 14+)
        boolean hasLaunchIntent = false;
        String startErr = null;
        try {
            Object app = currentApplication();
            if (app != null) {
                Object pm = app.getClass().getMethod("getPackageManager").invoke(app);
                if (pm != null) {
                    Object intent = pm.getClass().getMethod("getLaunchIntentForPackage", String.class).invoke(pm, pkg);
                    if (intent != null) {
                        hasLaunchIntent = true;
                        Class<?> intentClass = Class.forName("android.content.Intent");
                        int flags = FLAG_ACTIVITY_NEW_TASK | 0x00200000; // FLAG_ACTIVITY_RESET_TASK_IF_NEEDED
                        intentClass.getMethod("addFlags", int.class).invoke(intent, Integer.valueOf(flags));
                        app.getClass().getMethod("startActivity", intentClass).invoke(app, intent);
                        return PultResult.ok("launched " + pkg);
                    }
                }
            }
        } catch (Throwable err) {
            startErr = String.valueOf(err);
        }
        if (startErr != null) {
            return PultResult.fail("background launch blocked for " + pkg + ": " + startErr
                    + " (выдайте разрешение «Поверх других окон» или включите Shizuku)");
        }
        if (!hasLaunchIntent) {
            return PultResult.fail("app not found or package visibility restricted: " + pkg
                    + " (проверьте QUERY_ALL_PACKAGES или включите Shizuku)");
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

    private static PultResult clearAppData(String appPkg) {
        if (appPkg == null || appPkg.trim().isEmpty()) return PultResult.fail("empty app package");
        String pkg = appPkg.trim();
        if (!SAFE_PKG.matcher(pkg).matches()) return PultResult.fail("invalid package name");
        if (!ShizukuBridge.isReady()) {
            return PultResult.fail("Очистка данных приложения требует Shizuku (uid 2000). Запустите Shizuku и выдайте доступ.");
        }
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(new String[]{"pm", "clear", pkg}, 15);
            if (res.exitCode == 0) {
                String out = res.stdoutText().trim();
                return PultResult.ok(out.isEmpty() ? ("cleared " + pkg) : ("cleared " + pkg + ": " + out));
            }
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult uninstallApp(String appPkg) {
        if (appPkg == null || appPkg.trim().isEmpty()) return PultResult.fail("empty app package");
        String pkg = appPkg.trim();
        if (!SAFE_PKG.matcher(pkg).matches()) return PultResult.fail("invalid package name");
        if (pkg.equals(packageName())) {
            return PultResult.fail("Нельзя удалить текущее приложение с Пультом");
        }
        if (!ShizukuBridge.isReady()) {
            return PultResult.fail("Удаление приложения требует Shizuku (uid 2000). Запустите Shizuku и выдайте доступ.");
        }
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(new String[]{"pm", "uninstall", pkg}, 30);
            if (res.exitCode == 0) {
                String out = res.stdoutText().trim();
                return PultResult.ok(out.isEmpty() ? ("uninstalled " + pkg) : ("uninstalled " + pkg + ": " + out));
            }
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult inputCmd(String payloadJson) {
        boolean hasShizuku = ShizukuBridge.isReady();
        boolean hasA11y = PultAccessibilityService.isReady();
        String rawMode = firstNonEmpty(strOf(payloadJson, "mode"), strOf(payloadJson, "action"));
        String mode = rawMode == null ? "" : rawMode.trim().toLowerCase(Locale.US);

        // Volume keys work on every Android without Shizuku or Accessibility via AudioManager
        if (!hasShizuku && "keyevent".equals(mode)) {
            String rawKey = strOf(payloadJson, "key");
            String key = rawKey == null ? "" : rawKey.trim().toUpperCase(Locale.US);
            if ("VOLUME_UP".equals(key) || "VOLUME_DOWN".equals(key)) {
                return adjustVolumeKey("VOLUME_UP".equals(key) ? 1 : -1, key);
            }
        }

        if (!hasShizuku && !hasA11y) {
            PultResult inAppRes = inputInAppFallback(mode, payloadJson);
            if (inAppRes != null) return inAppRes;
            return PultResult.fail("Включите Спец. возможности «" + appDisplayName()
                    + "» (кнопка «Запросить разрешения» в панели) или Shizuku");
        }
        if (!hasShizuku && hasA11y) {
            try {
                if ("tap".equals(mode)) {
                    int x = PultClient.jsonInt(payloadJson, "x", -1);
                    int y = PultClient.jsonInt(payloadJson, "y", -1);
                    if (x < 0 || x > 10000 || y < 0 || y > 10000) {
                        return PultResult.fail("input tap requires x and y in [0..10000]");
                    }
                    return PultAccessibilityService.tap(x, y)
                            ? PultResult.ok("input tap ok (a11y)")
                            : PultResult.fail("a11y tap failed");
                }
                if ("swipe".equals(mode)) {
                    int x1 = PultClient.jsonInt(payloadJson, "x1", -1);
                    int y1 = PultClient.jsonInt(payloadJson, "y1", -1);
                    int x2 = PultClient.jsonInt(payloadJson, "x2", -1);
                    int y2 = PultClient.jsonInt(payloadJson, "y2", -1);
                    if (x1 < 0 || x1 > 10000 || y1 < 0 || y1 > 10000 || x2 < 0 || x2 > 10000 || y2 < 0 || y2 > 10000) {
                        return PultResult.fail("input swipe requires x1,y1,x2,y2 in [0..10000]");
                    }
                    int durationMs = clamp(PultClient.jsonInt(payloadJson, "durationMs", 300), 50, 5000);
                    return PultAccessibilityService.swipe(x1, y1, x2, y2, durationMs)
                            ? PultResult.ok("input swipe ok (a11y)")
                            : PultResult.fail("a11y swipe failed");
                }
                if ("text".equals(mode)) {
                    String text = strOf(payloadJson, "text");
                    if (text == null || text.isEmpty() || text.length() > 500) {
                        return PultResult.fail("input text requires 1..500 characters");
                    }
                    try {
                        clipboardSet(text);
                    } catch (Throwable ignored) {
                    }
                    return PultAccessibilityService.inputText(text)
                            ? PultResult.ok("input text ok (a11y, " + text.length() + " chars)")
                            : PultResult.fail("Не найдено активное поле ввода (a11y)");
                }
                if ("keyevent".equals(mode)) {
                    String rawKey = strOf(payloadJson, "key");
                    String key = rawKey == null ? "" : rawKey.trim().toUpperCase(Locale.US);
                    return PultAccessibilityService.globalKey(key)
                            ? PultResult.ok("input keyevent ok (a11y: " + key + ")")
                            : PultResult.fail("Unsupported or failed a11y keyevent: " + key);
                }
                return PultResult.fail("Unsupported input mode: " + mode);
            } catch (Throwable error) {
                return PultResult.fail(String.valueOf(error));
            }
        }
        try {
            String[] argv;
            if ("tap".equals(mode)) {
                int x = PultClient.jsonInt(payloadJson, "x", -1);
                int y = PultClient.jsonInt(payloadJson, "y", -1);
                if (x < 0 || x > 10000 || y < 0 || y > 10000) {
                    return PultResult.fail("input tap requires x and y in [0..10000]");
                }
                argv = new String[]{"input", "tap", String.valueOf(x), String.valueOf(y)};
            } else if ("swipe".equals(mode)) {
                int x1 = PultClient.jsonInt(payloadJson, "x1", -1);
                int y1 = PultClient.jsonInt(payloadJson, "y1", -1);
                int x2 = PultClient.jsonInt(payloadJson, "x2", -1);
                int y2 = PultClient.jsonInt(payloadJson, "y2", -1);
                if (x1 < 0 || x1 > 10000 || y1 < 0 || y1 > 10000 || x2 < 0 || x2 > 10000 || y2 < 0 || y2 > 10000) {
                    return PultResult.fail("input swipe requires x1,y1,x2,y2 in [0..10000]");
                }
                int durationMs = clamp(PultClient.jsonInt(payloadJson, "durationMs", 300), 50, 5000);
                argv = new String[]{
                        "input", "swipe",
                        String.valueOf(x1), String.valueOf(y1),
                        String.valueOf(x2), String.valueOf(y2),
                        String.valueOf(durationMs)
                };
            } else if ("text".equals(mode)) {
                String text = strOf(payloadJson, "text");
                if (text == null || text.isEmpty() || text.length() > 500) {
                    return PultResult.fail("input text requires 1..500 characters");
                }
                boolean isAscii = true;
                for (int i = 0; i < text.length(); i++) {
                    char ch = text.charAt(i);
                    if (ch < 0x20 || ch > 0x7e) {
                        isAscii = false;
                        break;
                    }
                }
                if (!isAscii) {
                    PultResult clipRes = clipboardSet(text);
                    if (clipRes.exitCode != 0) {
                        return PultResult.fail("Не удалось скопировать текст в буфер для вставки: " + clipRes.stderr);
                    }
                    try {
                        Thread.sleep(150L);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                    ShizukuBridge.ExecResult pasteRes = ShizukuBridge.execText(new String[]{"input", "keyevent", "279"}, 10);
                    if (pasteRes.exitCode == 0) {
                        return PultResult.ok("input text pasted (utf8, " + text.length() + " chars)");
                    }
                    return new PultResult(pasteRes.exitCode, pasteRes.stdoutText(), pasteRes.stderr, "{}");
                }
                String encoded = text.replace(" ", "%s");
                argv = new String[]{"input", "text", encoded};
            } else if ("keyevent".equals(mode)) {
                String rawKey = strOf(payloadJson, "key");
                String key = rawKey == null ? "" : rawKey.trim().toUpperCase(Locale.US);
                String code;
                if ("BACK".equals(key)) code = "4";
                else if ("HOME".equals(key)) code = "3";
                else if ("RECENTS".equals(key)) code = "187";
                else if ("POWER".equals(key)) code = "26";
                else if ("VOLUME_UP".equals(key)) code = "24";
                else if ("VOLUME_DOWN".equals(key)) code = "25";
                else return PultResult.fail("Unsupported keyevent: " + key);
                argv = new String[]{"input", "keyevent", code};
            } else {
                return PultResult.fail("Unsupported input mode: " + mode);
            }

            ShizukuBridge.ExecResult res = ShizukuBridge.execText(argv, 10);
            if (res.exitCode == 0) {
                String out = res.stdoutText().trim();
                return PultResult.ok(out.isEmpty() ? ("input " + mode + " ok") : out);
            }
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult adjustVolumeKey(int direction, String keyName) {
        try {
            Object app = currentApplication();
            if (app == null) return PultResult.fail("application context unavailable");
            Object am = app.getClass().getMethod("getSystemService", String.class).invoke(app, "audio");
            if (am == null) return PultResult.fail("audio service unavailable");
            am.getClass().getMethod("adjustVolume", int.class, int.class)
                    .invoke(am, Integer.valueOf(direction), Integer.valueOf(1)); // FLAG_SHOW_UI
            return PultResult.ok("input keyevent ok (audio: " + keyName + ")");
        } catch (Throwable err) {
            return PultResult.fail("audio volume failed: " + err);
        }
    }

    private static PultResult inputInAppFallback(final String mode, final String payloadJson) {
        final Object activity = currentResumedActivity();
        if (activity == null) return null;

        final AtomicReference<PultResult> resRef = new AtomicReference<PultResult>(null);
        if ("tap".equals(mode)) {
            final int x = PultClient.jsonInt(payloadJson, "x", -1);
            final int y = PultClient.jsonInt(payloadJson, "y", -1);
            if (x < 0 || x > 10000 || y < 0 || y > 10000) {
                return PultResult.fail("input tap requires x and y in [0..10000]");
            }
            PultResult mainRes = runOnMain(new Runnable() {
                public void run() {
                    try {
                        Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                        Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                        int[] loc = new int[]{0, 0};
                        decor.getClass().getMethod("getLocationOnScreen", int[].class).invoke(decor, (Object) loc);
                        float lx = x - loc[0];
                        float ly = y - loc[1];
                        long now = uptimeMillis();
                        boolean downOk = dispatchMotion(decor, now, now, 0, lx, ly);
                        boolean upOk = dispatchMotion(decor, now, now + 45L, 1, lx, ly);
                        if (downOk || upOk) {
                            resRef.set(PultResult.ok("input tap ok (app window)"));
                        } else {
                            resRef.set(PultResult.fail("in-app tap not handled — включите Спец. возможности «"
                                    + appDisplayName() + "» (кнопка «Запросить разрешения») или Shizuku"));
                        }
                    } catch (Throwable t) {
                        resRef.set(PultResult.fail("in-app tap failed: " + t));
                    }
                }
            });
            return mainRes.exitCode != 0 ? mainRes : resRef.get();
        }
        if ("swipe".equals(mode)) {
            final int x1 = PultClient.jsonInt(payloadJson, "x1", -1);
            final int y1 = PultClient.jsonInt(payloadJson, "y1", -1);
            final int x2 = PultClient.jsonInt(payloadJson, "x2", -1);
            final int y2 = PultClient.jsonInt(payloadJson, "y2", -1);
            if (x1 < 0 || x1 > 10000 || y1 < 0 || y1 > 10000 || x2 < 0 || x2 > 10000 || y2 < 0 || y2 > 10000) {
                return PultResult.fail("input swipe requires x1,y1,x2,y2 in [0..10000]");
            }
            final int durationMs = clamp(PultClient.jsonInt(payloadJson, "durationMs", 300), 50, 5000);
            PultResult mainRes = runOnMain(new Runnable() {
                public void run() {
                    try {
                        Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                        Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                        int[] loc = new int[]{0, 0};
                        decor.getClass().getMethod("getLocationOnScreen", int[].class).invoke(decor, (Object) loc);
                        float sx = x1 - loc[0];
                        float sy = y1 - loc[1];
                        float ex = x2 - loc[0];
                        float ey = y2 - loc[1];
                        long downTime = uptimeMillis();
                        dispatchMotion(decor, downTime, downTime, 0, sx, sy);
                        int steps = 8;
                        for (int i = 1; i <= steps; i++) {
                            float f = (float) i / (float) steps;
                            long et = downTime + (long) (durationMs * f);
                            dispatchMotion(decor, downTime, et, 2, sx + (ex - sx) * f, sy + (ey - sy) * f);
                        }
                        dispatchMotion(decor, downTime, downTime + durationMs, 1, ex, ey);
                        resRef.set(PultResult.ok("input swipe ok (app window)"));
                    } catch (Throwable t) {
                        resRef.set(PultResult.fail("in-app swipe failed: " + t));
                    }
                }
            });
            return mainRes.exitCode != 0 ? mainRes : resRef.get();
        }
        if ("text".equals(mode)) {
            final String text = strOf(payloadJson, "text");
            if (text == null || text.isEmpty() || text.length() > 500) {
                return PultResult.fail("input text requires 1..500 characters");
            }
            try {
                clipboardSet(text);
            } catch (Throwable ignored) {
            }
            PultResult mainRes = runOnMain(new Runnable() {
                public void run() {
                    try {
                        Object focus = null;
                        try {
                            focus = activity.getClass().getMethod("getCurrentFocus").invoke(activity);
                        } catch (Throwable ignored) {
                        }
                        Class<?> editCls = Class.forName("android.widget.EditText");
                        Object target = (focus != null && editCls.isInstance(focus)) ? focus : null;
                        if (target == null) {
                            Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                            Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                            target = findFirstVisibleViewOfType(decor, editCls, 0);
                        }
                        if (target == null) {
                            resRef.set(PultResult.fail("Поле ввода не найдено (включите Спец. возможности «"
                                    + appDisplayName() + "» или Shizuku)"));
                            return;
                        }
                        target.getClass().getMethod("setText", CharSequence.class).invoke(target, text);
                        resRef.set(PultResult.ok("input text ok (app window, " + text.length() + " chars)"));
                    } catch (Throwable t) {
                        resRef.set(PultResult.fail("in-app text failed: " + t));
                    }
                }
            });
            return mainRes.exitCode != 0 ? mainRes : resRef.get();
        }
        if ("keyevent".equals(mode)) {
            String rawKey = strOf(payloadJson, "key");
            String key = rawKey == null ? "" : rawKey.trim().toUpperCase(Locale.US);
            if ("BACK".equals(key)) {
                PultResult mainRes = runOnMain(new Runnable() {
                    public void run() {
                        try {
                            activity.getClass().getMethod("onBackPressed").invoke(activity);
                            resRef.set(PultResult.ok("input keyevent ok (app window: BACK)"));
                        } catch (Throwable t) {
                            resRef.set(PultResult.fail("in-app BACK failed: " + t));
                        }
                    }
                });
                return mainRes.exitCode != 0 ? mainRes : resRef.get();
            }
        }
        return null;
    }

    private static long uptimeMillis() {
        try {
            Class<?> sc = Class.forName("android.os.SystemClock");
            return ((Long) sc.getMethod("uptimeMillis").invoke(null)).longValue();
        } catch (Throwable ignored) {
            return System.currentTimeMillis();
        }
    }

    private static boolean dispatchMotion(Object decor, long downTime, long eventTime, int action, float x, float y)
            throws Exception {
        Class<?> meCls = Class.forName("android.view.MotionEvent");
        Method obtain = meCls.getMethod("obtain",
                long.class, long.class, int.class, float.class, float.class, int.class);
        Object ev = obtain.invoke(null,
                Long.valueOf(downTime), Long.valueOf(eventTime),
                Integer.valueOf(action), Float.valueOf(x), Float.valueOf(y), Integer.valueOf(0));
        if (ev == null) return false;
        try {
            Object handled = decor.getClass().getMethod("dispatchTouchEvent", meCls).invoke(decor, ev);
            return Boolean.TRUE.equals(handled);
        } finally {
            try {
                meCls.getMethod("recycle").invoke(ev);
            } catch (Throwable ignored) {
            }
        }
    }

    private static Object findFirstVisibleViewOfType(Object view, Class<?> targetCls, int depth) {
        if (view == null || depth > 22) return null;
        try {
            int vis = ((Integer) view.getClass().getMethod("getVisibility").invoke(view)).intValue();
            if (vis != 0) return null; // View.VISIBLE
            if (targetCls.isInstance(view)) return view;
            Class<?> vgCls = Class.forName("android.view.ViewGroup");
            if (vgCls.isInstance(view)) {
                int count = ((Integer) vgCls.getMethod("getChildCount").invoke(view)).intValue();
                Method getChildAt = vgCls.getMethod("getChildAt", int.class);
                for (int i = 0; i < count; i++) {
                    Object found = findFirstVisibleViewOfType(getChildAt.invoke(view, Integer.valueOf(i)), targetCls, depth + 1);
                    if (found != null) return found;
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static String dumpAppWindowUiTree(final Object activity) {
        final StringBuilder out = new StringBuilder();
        final int[] count = new int[]{0};
        PultResult res = runOnMain(new Runnable() {
            public void run() {
                try {
                    Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                    Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                    java.util.HashSet<String> seen = new java.util.HashSet<String>();
                    Class<?> vgCls = Class.forName("android.view.ViewGroup");
                    Class<?> tvCls = Class.forName("android.widget.TextView");
                    Class<?> etCls = Class.forName("android.widget.EditText");
                    walkAppView(decor, 0, count, seen, vgCls, tvCls, etCls, out);
                } catch (Throwable ignored) {
                }
            }
        });
        if (res.exitCode != 0) return null;
        String header = "App: " + packageName() + " (app window, " + count[0] + " elements)";
        return count[0] > 0 ? header + out : header + "\n(нет видимых элементов)";
    }

    private static void walkAppView(
            Object view,
            int depth,
            int[] count,
            java.util.HashSet<String> seen,
            Class<?> vgCls,
            Class<?> tvCls,
            Class<?> etCls,
            StringBuilder out) {
        if (view == null || depth > 24 || count[0] >= 70) return;
        try {
            int vis = ((Integer) view.getClass().getMethod("getVisibility").invoke(view)).intValue();
            if (vis != 0) return;
            int w = ((Integer) view.getClass().getMethod("getWidth").invoke(view)).intValue();
            int h = ((Integer) view.getClass().getMethod("getHeight").invoke(view)).intValue();
            if (w <= 0 || h <= 0) return;

            String text = "";
            if (tvCls.isInstance(view)) {
                Object tObj = tvCls.getMethod("getText").invoke(view);
                if (tObj != null) text = String.valueOf(tObj).replace('\n', ' ').replace('\r', ' ').trim();
            }
            String desc = "";
            Object dObj = view.getClass().getMethod("getContentDescription").invoke(view);
            if (dObj != null) desc = String.valueOf(dObj).replace('\n', ' ').replace('\r', ' ').trim();
            boolean clickable = Boolean.TRUE.equals(view.getClass().getMethod("isClickable").invoke(view));
            boolean editable = etCls.isInstance(view);

            if (!text.isEmpty() || !desc.isEmpty() || editable || (clickable && w < 780 && h < 400)) {
                int[] loc = new int[]{0, 0};
                view.getClass().getMethod("getLocationOnScreen", int[].class).invoke(view, (Object) loc);
                int l = loc[0];
                int t = loc[1];
                int r = l + w;
                int b = t + h;
                int cx = (l + r) / 2;
                int cy = (t + b) / 2;
                String label = text;
                if (!desc.isEmpty()) label = label.isEmpty() ? desc : (label + " / " + desc);
                if (label.length() > 90) label = label.substring(0, 90);
                StringBuilder flags = new StringBuilder();
                if (clickable) flags.append("click");
                if (editable) {
                    if (flags.length() > 0) flags.append(',');
                    flags.append("edit");
                }
                String key = cx + "," + cy + "," + label + "," + flags;
                if (seen.add(key)) {
                    count[0]++;
                    String cls = view.getClass().getSimpleName();
                    out.append('\n').append('[').append(count[0]).append("] (").append(cx).append(',').append(cy).append(')');
                    if (flags.length() > 0) out.append(" [").append(flags).append(']');
                    if (!label.isEmpty()) out.append(" \"").append(label).append('"');
                    else out.append(' ').append(cls);
                    out.append(" [").append(l).append(',').append(t).append("..").append(r).append(',').append(b).append(']');
                }
            }

            if (vgCls.isInstance(view) && count[0] < 70) {
                int n = ((Integer) vgCls.getMethod("getChildCount").invoke(view)).intValue();
                Method getChildAt = vgCls.getMethod("getChildAt", int.class);
                for (int i = 0; i < n && count[0] < 70; i++) {
                    walkAppView(getChildAt.invoke(view, Integer.valueOf(i)), depth + 1, count, seen, vgCls, tvCls, etCls, out);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static PultResult uiTree() {
        if (!ShizukuBridge.isReady()) {
            if (PultAccessibilityService.isReady()) {
                String parsed = PultAccessibilityService.dumpUiTreeText();
                if (parsed != null && !parsed.isEmpty()) {
                    int lineCount = 0;
                    String[] lines = parsed.split("\\r?\\n");
                    if (lines.length > 1) lineCount = lines.length - 1;
                    String payload = "{\"count\":" + lineCount + ",\"text\":\"" + PultClient.escape(parsed) + "\"}";
                    return new PultResult(0, parsed, "", payload);
                }
                return PultResult.fail("Спец. возможности не вернули разметку активного окна");
            }
            Object liveAct = currentResumedActivity();
            if (liveAct != null) {
                String parsed = dumpAppWindowUiTree(liveAct);
                if (parsed != null && !parsed.isEmpty()) {
                    int lineCount = 0;
                    String[] lines = parsed.split("\\r?\\n");
                    if (lines.length > 1) lineCount = lines.length - 1;
                    String payload = "{\"count\":" + lineCount + ",\"text\":\"" + PultClient.escape(parsed) + "\"}";
                    return new PultResult(0, parsed, "", payload);
                }
            }
            return PultResult.fail("Анализ UI-дерева (ui_tree) требует Спец. возможности «" + appDisplayName()
                    + "» (кнопка «Запросить разрешения» в панели) или Shizuku.");
        }
        try {
            String cmd = "uiautomator dump /data/local/tmp/pult_ui.xml >/dev/null 2>&1 && cat /data/local/tmp/pult_ui.xml; rm -f /data/local/tmp/pult_ui.xml";
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(new String[]{"sh", "-c", cmd}, 20);
            String xml = res.stdoutText();
            if (xml == null || !xml.contains("<hierarchy")) {
                return PultResult.fail("uiautomator не вернул разметку экрана"
                        + (res.stderr != null && !res.stderr.trim().isEmpty() ? ": " + res.stderr.trim() : ""));
            }
            String parsed = parseUiHierarchyXml(xml);
            int lineCount = 0;
            String[] lines = parsed.split("\\r?\\n");
            if (lines.length > 1) lineCount = lines.length - 1;
            String payload = "{\"count\":" + lineCount + ",\"text\":\"" + PultClient.escape(parsed) + "\"}";
            return new PultResult(0, parsed, "", payload);
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static String parseUiHierarchyXml(String xml) {
        StringBuilder out = new StringBuilder();
        String app = "";
        int pos = 0;
        int idx = 0;
        int listX1 = -1, listY1 = -1, listX2 = -1, listY2 = -1;
        java.util.HashSet<String> seen = new java.util.HashSet<String>();
        while (idx < 70) {
            int start = xml.indexOf("<node ", pos);
            if (start < 0) break;
            int end = xml.indexOf('>', start);
            if (end < 0) break;
            String node = xml.substring(start, end + 1);
            pos = end + 1;

            String pkg = xmlAttr(node, "package");
            if (app.isEmpty() && !pkg.isEmpty()) app = pkg;
            String text = xmlAttr(node, "text");
            String desc = xmlAttr(node, "content-desc");
            String resRaw = xmlAttr(node, "resource-id");
            int slash = resRaw.lastIndexOf('/');
            String resId = slash >= 0 ? resRaw.substring(slash + 1) : resRaw;
            String clsRaw = xmlAttr(node, "class");
            int dot = clsRaw.lastIndexOf('.');
            String cls = dot >= 0 ? clsRaw.substring(dot + 1) : clsRaw;
            boolean clickable = "true".equals(xmlAttr(node, "clickable"));
            boolean scrollable = "true".equals(xmlAttr(node, "scrollable"));
            boolean editable = clsRaw.toLowerCase(Locale.US).contains("edittext");
            String bounds = xmlAttr(node, "bounds");
            int[] b = parseBounds(bounds);
            if (b == null) continue;
            int w = b[2] - b[0];
            int h = b[3] - b[1];
            if (w <= 0 || h <= 0) continue;

            if (scrollable && (clsRaw.contains("RecyclerView") || clsRaw.contains("ListView"))) {
                listX1 = b[0];
                listY1 = b[1];
                listX2 = b[2];
                listY2 = b[3];
            }
            boolean isRowInList = listX1 >= 0
                    && (clsRaw.endsWith("ViewGroup") || clsRaw.endsWith("LinearLayout") || clsRaw.endsWith("FrameLayout"))
                    && w >= 250 && h >= 50 && h <= 260
                    && b[1] >= listY1 && b[3] <= listY2;

            if (text.isEmpty() && desc.isEmpty() && !editable && !scrollable && !isRowInList
                    && !(clickable && w < 780 && h < 400)) {
                continue;
            }
            int cx = (b[0] + b[2]) / 2;
            int cy = (b[1] + b[3]) / 2;
            String label = text;
            if (!desc.isEmpty()) {
                label = label.isEmpty() ? desc : (label + " / " + desc);
            }
            if (label.length() > 90) label = label.substring(0, 90);
            StringBuilder flags = new StringBuilder();
            if (clickable) flags.append("click");
            if (scrollable) { if (flags.length() > 0) flags.append(','); flags.append("scroll"); }
            if (editable) { if (flags.length() > 0) flags.append(','); flags.append("edit"); }
            if (label.isEmpty() && isRowInList) { if (flags.length() > 0) flags.append(','); flags.append("row"); }

            String key = cx + "," + cy + "," + label + "," + flags;
            if (!seen.add(key)) continue;

            idx++;
            out.append('\n').append('[').append(idx).append("] (").append(cx).append(',').append(cy).append(')');
            if (flags.length() > 0) out.append(" [").append(flags).append(']');
            if (!label.isEmpty()) out.append(" \"").append(label).append('"');
            else out.append(' ').append(cls);
            if (!resId.isEmpty()) out.append(" #").append(resId);
            out.append(" [").append(b[0]).append(',').append(b[1]).append("..").append(b[2]).append(',').append(b[3]).append(']');
        }
        String header = "App: " + (app.isEmpty() ? "unknown" : app) + " (" + idx + " elements)";
        return idx > 0 ? header + out : header + "\n(нет видимых элементов)";
    }

    private static String xmlAttr(String node, String name) {
        String key = name + "=\"";
        int i = node.indexOf(key);
        if (i < 0) return "";
        int start = i + key.length();
        int end = node.indexOf('"', start);
        if (end < 0) return "";
        return decodeXmlEntities(node.substring(start, end)).trim();
    }

    private static String decodeXmlEntities(String s) {
        if (s.indexOf('&') < 0) return s;
        return s.replace("&quot;", "\"")
                .replace("&apos;", "'")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&amp;", "&");
    }

    private static int[] parseBounds(String bounds) {
        if (bounds == null || !bounds.startsWith("[")) return null;
        try {
            int mid = bounds.indexOf("][");
            if (mid < 0 || !bounds.endsWith("]")) return null;
            String p1 = bounds.substring(1, mid);
            String p2 = bounds.substring(mid + 2, bounds.length() - 1);
            int c1 = p1.indexOf(',');
            int c2 = p2.indexOf(',');
            if (c1 < 0 || c2 < 0) return null;
            return new int[]{
                    Integer.parseInt(p1.substring(0, c1)),
                    Integer.parseInt(p1.substring(c1 + 1)),
                    Integer.parseInt(p2.substring(0, c2)),
                    Integer.parseInt(p2.substring(c2 + 1))
            };
        } catch (Throwable ignored) {
            return null;
        }
    }

    private PultResult startLiveStream(String payloadJson) {
        final PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");
        streamQuality = clamp(PultClient.jsonInt(payloadJson, "quality", 55), 30, 90);
        streamMaxWidth = clamp(PultClient.jsonInt(payloadJson, "maxWidth", 540), 240, 1080);
        if (!streamActive.compareAndSet(false, true)) {
            return PultResult.ok("stream already active");
        }
        Thread t = new Thread(new Runnable() {
            public void run() {
                int failures = 0;
                int[] dims = new int[]{0, 0};
                try {
                    while (c.isRunning() && PultClient.isAndroidInteractive()) {
                        dims[0] = 0;
                        dims[1] = 0;
                        long t0 = System.currentTimeMillis();
                        byte[] jpeg = captureFrameJpeg(streamQuality, streamMaxWidth, dims);
                        if (jpeg != null && jpeg.length > 0) {
                            boolean watching = c.uploadLiveFrame(jpeg, dims[0], dims[1]);
                            if (!watching) break;
                            failures = 0;
                            long elapsed = System.currentTimeMillis() - t0;
                            long minFrameMs = ShizukuBridge.isReady() ? 180L : 1020L;
                            if (elapsed < minFrameMs) {
                                try {
                                    Thread.sleep(minFrameMs - elapsed);
                                } catch (InterruptedException ignored) {
                                    break;
                                }
                            }
                        } else {
                            failures++;
                            if (failures >= 4) break;
                            try {
                                Thread.sleep(600L);
                            } catch (InterruptedException ignored) {
                                break;
                            }
                        }
                    }
                } finally {
                    streamActive.set(false);
                }
            }
        }, "pult-live-stream");
        t.setDaemon(true);
        t.start();
        return PultResult.ok("stream started");
    }

    private byte[] captureFrameJpeg(int quality, int maxWidth, int[] outDims) {
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execBytes(new String[]{"screencap", "-p"}, 10);
                byte[] png = res.stdout;
                if (res.exitCode == 0 && isPng(png)) {
                    Object[] compressed = compressPngToJpeg(png, quality, maxWidth);
                    if (compressed != null) {
                        if (outDims != null && outDims.length >= 2) {
                            outDims[0] = ((Integer) compressed[1]).intValue();
                            outDims[1] = ((Integer) compressed[2]).intValue();
                        }
                        return (byte[]) compressed[0];
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        if (PultAccessibilityService.isReady()) {
            byte[] shot = PultAccessibilityService.takeScreenshotBytes(true, quality, maxWidth, outDims);
            if (shot != null && shot.length > 0) return shot;
        }
        final AtomicReference<byte[]> imgRef = new AtomicReference<byte[]>(null);
        final int[] dimsRef = new int[]{0, 0};
        PultResult mainRes = runOnMain(new Runnable() {
            public void run() {
                Object bitmap = null;
                Object scaled = null;
                try {
                    Object activity = currentResumedActivity();
                    if (activity == null) return;
                    Object window = activity.getClass().getMethod("getWindow").invoke(activity);
                    Object decor = window.getClass().getMethod("getDecorView").invoke(window);
                    int w = ((Integer) decor.getClass().getMethod("getWidth").invoke(decor)).intValue();
                    int h = ((Integer) decor.getClass().getMethod("getHeight").invoke(decor)).intValue();
                    if (w <= 0 || h <= 0) return;
                    dimsRef[0] = w;
                    dimsRef[1] = h;
                    Class<?> bmpClass = Class.forName("android.graphics.Bitmap");
                    Class<?> cfgClass = Class.forName("android.graphics.Bitmap$Config");
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    Object argb = Enum.valueOf((Class<Enum>) cfgClass, "ARGB_8888");
                    bitmap = bmpClass.getMethod("createBitmap", int.class, int.class, cfgClass)
                            .invoke(null, Integer.valueOf(w), Integer.valueOf(h), argb);
                    Class<?> canvasClass = Class.forName("android.graphics.Canvas");
                    Object canvas = canvasClass.getConstructor(bmpClass).newInstance(bitmap);
                    decor.getClass().getMethod("draw", canvasClass).invoke(decor, canvas);
                    Object target = bitmap;
                    if (w > maxWidth) {
                        int targetH = Math.max(1, (int) Math.round((double) h * maxWidth / (double) w));
                        scaled = bmpClass.getMethod("createScaledBitmap", bmpClass, int.class, int.class, boolean.class)
                                .invoke(null, bitmap, Integer.valueOf(maxWidth), Integer.valueOf(targetH), Boolean.TRUE);
                        if (scaled != null) target = scaled;
                    }
                    Class<?> fmtClass = Class.forName("android.graphics.Bitmap$CompressFormat");
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    Object jpgFmt = Enum.valueOf((Class<Enum>) fmtClass, "JPEG");
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                            .invoke(target, jpgFmt, Integer.valueOf(quality), bos);
                    byte[] out = bos.toByteArray();
                    if (out.length > 100 * 1024 && quality > 45) {
                        ByteArrayOutputStream bos2 = new ByteArrayOutputStream();
                        bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                                .invoke(target, jpgFmt, Integer.valueOf(45), bos2);
                        out = bos2.toByteArray();
                    }
                    if (out.length > 0) imgRef.set(out);
                } catch (Throwable ignored) {
                } finally {
                    recycleBitmapQuietly(scaled, bitmap);
                    recycleBitmapQuietly(bitmap, null);
                }
            }
        });
        if (mainRes.exitCode != 0) return null;
        if (outDims != null && outDims.length >= 2) {
            outDims[0] = dimsRef[0];
            outDims[1] = dimsRef[1];
        }
        return imgRef.get();
    }

    private PultResult screenshot(String payloadJson) {
        PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");

        String fmtParam = strOf(payloadJson, "format");
        final String wantedFormat = "png".equalsIgnoreCase(fmtParam) ? "png" : "jpeg";
        final int quality = clamp(PultClient.jsonInt(payloadJson, "quality", 65), 30, 95);
        final int maxWidth = clamp(PultClient.jsonInt(payloadJson, "maxWidth", 720), 240, 1440);

        // Primary: full system screenshot via Shizuku screencap -p
        if (ShizukuBridge.isReady()) {
            try {
                ShizukuBridge.ExecResult res = ShizukuBridge.execBytes(new String[]{"screencap", "-p"}, 15);
                byte[] png = res.stdout;
                if (res.exitCode == 0 && isPng(png)) {
                    if ("jpeg".equals(wantedFormat)) {
                        Object[] compressed = compressPngToJpeg(png, quality, maxWidth);
                        if (compressed != null) {
                            byte[] jpeg = (byte[]) compressed[0];
                            int origW = ((Integer) compressed[1]).intValue();
                            int origH = ((Integer) compressed[2]).intValue();
                            String fileId = c.uploadFile("screen.jpg", "image/jpeg", jpeg);
                            return new PultResult(0,
                                    "screenshot (shizuku, " + jpeg.length + " B)",
                                    "",
                                    "{\"fileId\":\"" + PultClient.escape(fileId)
                                            + "\",\"width\":" + origW
                                            + ",\"height\":" + origH
                                            + ",\"format\":\"jpeg\"}");
                        }
                    }
                    int[] dims = probePngDimensions(png);
                    String fileId = c.uploadFile("screen.png", "image/png", png);
                    return new PultResult(0,
                            "screenshot (shizuku, " + png.length + " B)",
                            "",
                            "{\"fileId\":\"" + PultClient.escape(fileId)
                                    + "\",\"width\":" + dims[0]
                                    + ",\"height\":" + dims[1]
                                    + ",\"format\":\"png\"}");
                }
            } catch (Throwable error) {
                // fall through to in-app fallback
            }
        }

        // Tier 2: full system screenshot via AccessibilityService (Android 11+, no Shizuku/root)
        if (PultAccessibilityService.isReady()) {
            int[] dims = new int[]{0, 0};
            boolean wantJpeg = "jpeg".equals(wantedFormat);
            byte[] shot = PultAccessibilityService.takeScreenshotBytes(wantJpeg, quality, maxWidth, dims);
            if (shot != null && shot.length > 0) {
                try {
                    String fname = wantJpeg ? "screen-a11y.jpg" : "screen-a11y.png";
                    String mime = wantJpeg ? "image/jpeg" : "image/png";
                    String fileId = c.uploadFile(fname, mime, shot);
                    return new PultResult(0,
                            "screenshot (a11y, " + shot.length + " B)",
                            "",
                            "{\"fileId\":\"" + PultClient.escape(fileId)
                                    + "\",\"width\":" + dims[0]
                                    + ",\"height\":" + dims[1]
                                    + ",\"format\":\"" + wantedFormat + "\"}");
                } catch (Throwable ignored) {
                }
            }
        }

        // Fallback: in-app DecorView capture when the host Activity is in foreground
        final AtomicReference<byte[]> imgRef = new AtomicReference<byte[]>(null);
        final AtomicReference<String> errRef = new AtomicReference<String>(null);
        final AtomicReference<String> actualFmtRef = new AtomicReference<String>(wantedFormat);
        final int[] dimsRef = new int[]{0, 0};
        PultResult mainRes = runOnMain(new Runnable() {
            public void run() {
                Object bitmap = null;
                Object scaled = null;
                try {
                    Object activity = currentResumedActivity();
                    if (activity == null) {
                        errRef.set("Скриншот всего экрана требует Спец. возможности «" + appDisplayName() + "» (Android 11+) или Shizuku.");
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
                    dimsRef[0] = w;
                    dimsRef[1] = h;
                    Class<?> bmpClass = Class.forName("android.graphics.Bitmap");
                    Class<?> cfgClass = Class.forName("android.graphics.Bitmap$Config");
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    Object argb = Enum.valueOf((Class<Enum>) cfgClass, "ARGB_8888");
                    bitmap = bmpClass.getMethod("createBitmap", int.class, int.class, cfgClass)
                            .invoke(null, Integer.valueOf(w), Integer.valueOf(h), argb);
                    Class<?> canvasClass = Class.forName("android.graphics.Canvas");
                    Object canvas = canvasClass.getConstructor(bmpClass).newInstance(bitmap);
                    decor.getClass().getMethod("draw", canvasClass).invoke(decor, canvas);

                    Object target = bitmap;
                    if ("jpeg".equals(wantedFormat) && w > maxWidth) {
                        int targetH = Math.max(1, (int) Math.round((double) h * maxWidth / (double) w));
                        scaled = bmpClass.getMethod("createScaledBitmap", bmpClass, int.class, int.class, boolean.class)
                                .invoke(null, bitmap, Integer.valueOf(maxWidth), Integer.valueOf(targetH), Boolean.TRUE);
                        if (scaled != null) target = scaled;
                    }
                    Class<?> fmtClass = Class.forName("android.graphics.Bitmap$CompressFormat");
                    if ("jpeg".equals(wantedFormat)) {
                        @SuppressWarnings({"unchecked", "rawtypes"})
                        Object jpgFmt = Enum.valueOf((Class<Enum>) fmtClass, "JPEG");
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                                .invoke(target, jpgFmt, Integer.valueOf(quality), bos);
                        byte[] out = bos.toByteArray();
                        if (out.length > 120 * 1024 && quality > 50) {
                            ByteArrayOutputStream bos2 = new ByteArrayOutputStream();
                            bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                                    .invoke(target, jpgFmt, Integer.valueOf(50), bos2);
                            out = bos2.toByteArray();
                        }
                        imgRef.set(out);
                        actualFmtRef.set("jpeg");
                    } else {
                        @SuppressWarnings({"unchecked", "rawtypes"})
                        Object pngFmt = Enum.valueOf((Class<Enum>) fmtClass, "PNG");
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class)
                                .invoke(target, pngFmt, Integer.valueOf(90), bos);
                        imgRef.set(bos.toByteArray());
                        actualFmtRef.set("png");
                    }
                } catch (Throwable t) {
                    errRef.set(String.valueOf(t));
                } finally {
                    recycleBitmapQuietly(scaled, bitmap);
                    recycleBitmapQuietly(bitmap, null);
                }
            }
        });
        if (mainRes.exitCode != 0) return mainRes;
        if (errRef.get() != null) return PultResult.fail(errRef.get());
        byte[] bytes = imgRef.get();
        if (bytes == null || bytes.length == 0) return PultResult.fail("empty screenshot");
        String actualFmt = actualFmtRef.get();
        String fname = "jpeg".equals(actualFmt) ? "screen-app.jpg" : "screen-app.png";
        String mime = "jpeg".equals(actualFmt) ? "image/jpeg" : "image/png";
        try {
            String fileId = c.uploadFile(fname, mime, bytes);
            return new PultResult(0,
                    "screenshot (app window, " + bytes.length + " B)",
                    "",
                    "{\"fileId\":\"" + PultClient.escape(fileId)
                            + "\",\"width\":" + dimsRef[0]
                            + ",\"height\":" + dimsRef[1]
                            + ",\"format\":\"" + actualFmt + "\"}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static Object[] compressPngToJpeg(byte[] png, int quality, int maxWidth) {
        Object bitmap = null;
        Object scaled = null;
        try {
            Class<?> bfClass = Class.forName("android.graphics.BitmapFactory");
            bitmap = bfClass.getMethod("decodeByteArray", byte[].class, int.class, int.class)
                    .invoke(null, png, Integer.valueOf(0), Integer.valueOf(png.length));
            if (bitmap == null) return null;

            Class<?> bmpClass = Class.forName("android.graphics.Bitmap");
            int origW = ((Integer) bmpClass.getMethod("getWidth").invoke(bitmap)).intValue();
            int origH = ((Integer) bmpClass.getMethod("getHeight").invoke(bitmap)).intValue();
            if (origW <= 0 || origH <= 0) return null;

            Object target = bitmap;
            if (origW > maxWidth) {
                int targetH = Math.max(1, (int) Math.round((double) origH * maxWidth / (double) origW));
                scaled = bmpClass.getMethod("createScaledBitmap", bmpClass, int.class, int.class, boolean.class)
                        .invoke(null, bitmap, Integer.valueOf(maxWidth), Integer.valueOf(targetH), Boolean.TRUE);
                if (scaled != null) target = scaled;
            }

            Class<?> fmtClass = Class.forName("android.graphics.Bitmap$CompressFormat");
            @SuppressWarnings({"unchecked", "rawtypes"})
            Object jpgFmt = Enum.valueOf((Class<Enum>) fmtClass, "JPEG");
            Method compress = bmpClass.getMethod("compress", fmtClass, int.class, java.io.OutputStream.class);

            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            compress.invoke(target, jpgFmt, Integer.valueOf(quality), bos);
            byte[] jpeg = bos.toByteArray();
            if (jpeg.length > 120 * 1024 && quality > 50) {
                ByteArrayOutputStream bos2 = new ByteArrayOutputStream();
                compress.invoke(target, jpgFmt, Integer.valueOf(50), bos2);
                jpeg = bos2.toByteArray();
            }
            if (jpeg.length == 0) return null;
            return new Object[]{jpeg, Integer.valueOf(origW), Integer.valueOf(origH)};
        } catch (Throwable ignored) {
            return null;
        } finally {
            recycleBitmapQuietly(scaled, bitmap);
            recycleBitmapQuietly(bitmap, null);
        }
    }

    private static int[] probePngDimensions(byte[] png) {
        if (png != null && png.length >= 24 && isPng(png)) {
            int w = ((png[16] & 0xff) << 24)
                    | ((png[17] & 0xff) << 16)
                    | ((png[18] & 0xff) << 8)
                    | (png[19] & 0xff);
            int h = ((png[20] & 0xff) << 24)
                    | ((png[21] & 0xff) << 16)
                    | ((png[22] & 0xff) << 8)
                    | (png[23] & 0xff);
            if (w > 0 && h > 0) return new int[]{w, h};
        }
        return new int[]{0, 0};
    }

    private static void recycleBitmapQuietly(Object bmp, Object skipIfSame) {
        if (bmp == null || bmp == skipIfSame) return;
        try {
            bmp.getClass().getMethod("recycle").invoke(bmp);
        } catch (Throwable ignored) {
        }
    }

    private static boolean isPng(byte[] data) {
        return data != null && data.length > 8
                && (data[0] & 0xff) == 0x89
                && data[1] == 0x50
                && data[2] == 0x4E
                && data[3] == 0x47;
    }

    static Object currentResumedActivity() {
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
        File tmpApk = null;
        try {
            tmpApk = createTempApkFile("pult-install.apk");
            if (fileId != null && !fileId.trim().isEmpty()) {
                if (c == null) return PultResult.fail("client not initialized");
                c.downloadToFile("/api/device/files/" + fileId.trim(), tmpApk, MAX_INSTALL_BYTES, null);
            } else if (url != null && !url.trim().isEmpty()) {
                if (c == null) return PultResult.fail("client not initialized");
                c.downloadToFile(url.trim(), tmpApk, MAX_INSTALL_BYTES, null);
            } else {
                return PultResult.fail("Укажите fileId или url APK");
            }
            long apkLen = tmpApk.length();
            if (apkLen < 4L) return PultResult.fail("пустой APK");
            ShizukuBridge.ExecResult res = ShizukuBridge.execWithInputFile(
                    new String[]{"pm", "install", "-r", "-S", String.valueOf(apkLen)},
                    tmpApk,
                    150);
            if (res.exitCode == 0) return PultResult.ok(res.stdoutText().trim());
            return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        } finally {
            deleteQuietly(tmpApk);
        }
    }

    PultResult handleAutoUpdate(
            String jobId,
            String sdkBuild,
            String downloadPath,
            String sha256,
            long sizeBytes,
            boolean manual) {
        PultClient c = this.client;
        if (c == null) return PultResult.fail("client not initialized");
        String targetBuild = sdkBuild == null ? "" : sdkBuild.trim();
        if (!manual && !targetBuild.isEmpty() && targetBuild.equals(Config.SDK_BUILD)) {
            return PultResult.ok("SDK уже актуален (" + targetBuild + ")");
        }
        Object appObj = currentApplication();
        if (!(appObj instanceof android.content.Context)) {
            return PultResult.fail("application context unavailable");
        }
        final android.content.Context ctx = (android.content.Context) appObj;
        if (!manual && !targetBuild.isEmpty()) {
            String prevBuild = getUpdatePrefString(ctx, KEY_LAST_UPDATE_BUILD);
            long prevAt = getUpdatePrefLong(ctx, KEY_LAST_UPDATE_AT);
            if (targetBuild.equals(prevBuild) && (System.currentTimeMillis() - prevAt) < 12L * 3600L * 1000L) {
                return PultResult.ok("Обновление " + targetBuild + " уже предложено");
            }
        }
        if (!updateInFlight.compareAndSet(false, true)) {
            return PultResult.ok("Обновление уже выполняется");
        }
        File tmpApk = null;
        try {
            if (!targetBuild.isEmpty()) {
                setUpdatePref(ctx, targetBuild, System.currentTimeMillis());
            }
            String path = (downloadPath == null || downloadPath.trim().isEmpty())
                    ? "/api/device/update"
                    : downloadPath.trim();
            tmpApk = createTempApkFile("pult-update.apk");
            c.downloadToFile(path, tmpApk, MAX_INSTALL_BYTES, sha256);
            long apkLen = tmpApk.length();
            if (apkLen < 4L) {
                return PultResult.fail("скачан пустой файл обновления");
            }

            // Primary: silent streaming install via Shizuku or root (uid 2000 / uid 0)
            if (ShizukuBridge.isReady()) {
                ShizukuBridge.ExecResult res = ShizukuBridge.execWithInputFile(
                        new String[]{"pm", "install", "-r", "-d", "-S", String.valueOf(apkLen)},
                        tmpApk,
                        150);
                if (res.exitCode != 0) {
                    res = ShizukuBridge.execWithInputFile(
                            new String[]{"pm", "install", "-r", "-S", String.valueOf(apkLen)},
                            tmpApk,
                            150);
                }
                if (res.exitCode == 0) {
                    String out = res.stdoutText().trim();
                    return PultResult.ok(out.isEmpty() ? ("Обновлено до " + targetBuild) : out);
                }
                return new PultResult(res.exitCode, res.stdoutText(), res.stderr, "{}");
            }

            // Fallback: standard Android PackageInstaller.Session (no root / no Shizuku)
            return installViaPackageInstaller(ctx, tmpApk, targetBuild);
        } catch (Throwable err) {
            return PultResult.fail("Ошибка автообновления: " + String.valueOf(err));
        } finally {
            deleteQuietly(tmpApk);
            updateInFlight.set(false);
        }
    }

    private static PultResult installViaPackageInstaller(
            final android.content.Context ctx,
            File apkFile,
            final String targetBuild) {
        try {
            Object pm = ctx.getClass().getMethod("getPackageManager").invoke(ctx);
            if (pm == null) return PultResult.fail("PackageManager недоступен");

            if (android.os.Build.VERSION.SDK_INT >= 26) {
                try {
                    Boolean canInstall = (Boolean) pm.getClass().getMethod("canRequestPackageInstalls").invoke(pm);
                    if (Boolean.FALSE.equals(canInstall)) {
                        promptUnknownSourcesPermission(ctx, targetBuild);
                        return PultResult.ok("Требуется разрешение на установку обновлений (отправлено уведомление)");
                    }
                } catch (Throwable ignored) {
                }
            }

            Object installer = pm.getClass().getMethod("getPackageInstaller").invoke(pm);
            if (installer == null) return PultResult.fail("PackageInstaller недоступен");

            Class<?> paramsCls = Class.forName("android.content.pm.PackageInstaller$SessionParams");
            Object params = paramsCls.getConstructor(int.class).newInstance(Integer.valueOf(1)); // MODE_FULL_INSTALL
            try {
                paramsCls.getMethod("setAppPackageName", String.class).invoke(params, ctx.getPackageName());
            } catch (Throwable ignored) {
            }
            if (android.os.Build.VERSION.SDK_INT >= 31) {
                try {
                    paramsCls.getMethod("setRequireUserAction", int.class).invoke(params, Integer.valueOf(2)); // USER_ACTION_NOT_REQUIRED
                } catch (Throwable ignored) {
                }
            }

            int sessionId = ((Integer) installer.getClass().getMethod("createSession", paramsCls)
                    .invoke(installer, params)).intValue();
            Object session = installer.getClass().getMethod("openSession", int.class)
                    .invoke(installer, Integer.valueOf(sessionId));
            long apkLen = apkFile.length();
            java.io.OutputStream out = (java.io.OutputStream) session.getClass()
                    .getMethod("openWrite", String.class, long.class, long.class)
                    .invoke(session, "pult_update.apk", Long.valueOf(0L), Long.valueOf(apkLen));
            FileInputStream fis = new FileInputStream(apkFile);
            try {
                byte[] buf = new byte[65536];
                int n;
                while ((n = fis.read(buf)) >= 0) {
                    if (n > 0) out.write(buf, 0, n);
                }
                session.getClass().getMethod("fsync", java.io.OutputStream.class).invoke(session, out);
            } finally {
                try {
                    fis.close();
                } catch (Throwable ignored) {
                }
                try {
                    out.close();
                } catch (Throwable ignored) {
                }
            }

            final String action = "dev.pult.sdk.UPDATE_STATUS." + ctx.getPackageName();
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicReference<PultResult> outcome = new AtomicReference<PultResult>(
                    PultResult.ok("Обновление подготовлено к установке"));
            final android.content.BroadcastReceiver receiver = new android.content.BroadcastReceiver() {
                public void onReceive(android.content.Context c, android.content.Intent intent) {
                    if (intent == null) return;
                    try {
                        Method getInt = intent.getClass().getMethod("getIntExtra", String.class, int.class);
                        int status = ((Integer) getInt.invoke(
                                intent, "android.content.pm.extra.STATUS", Integer.valueOf(-99))).intValue();
                        String msg = "";
                        try {
                            Object m = intent.getClass().getMethod("getStringExtra", String.class)
                                    .invoke(intent, "android.content.pm.extra.STATUS_MESSAGE");
                            if (m != null) msg = String.valueOf(m);
                        } catch (Throwable ignored) {
                        }
                        if (status == -1) { // STATUS_PENDING_USER_ACTION
                            Object confirmObj = null;
                            try {
                                confirmObj = intent.getClass().getMethod("getParcelableExtra", String.class)
                                        .invoke(intent, "android.intent.extra.INTENT");
                            } catch (Throwable ignored) {
                            }
                            if (confirmObj != null) {
                                try {
                                    confirmObj.getClass().getMethod("addFlags", int.class)
                                            .invoke(confirmObj, Integer.valueOf(FLAG_ACTIVITY_NEW_TASK));
                                } catch (Throwable ignored) {
                                }
                                boolean opened = false;
                                Object liveAct = currentResumedActivity();
                                if (liveAct != null) {
                                    try {
                                        liveAct.getClass().getMethod("startActivity", confirmObj.getClass())
                                                .invoke(liveAct, confirmObj);
                                        opened = true;
                                    } catch (Throwable ignored) {
                                    }
                                }
                                postUpdateNotification(
                                        ctx,
                                        "Доступно обновление «" + appDisplayName() + "»",
                                        "Нажмите, чтобы обновить приложение" + (targetBuild.isEmpty() ? "" : (" (" + targetBuild + ")")),
                                        confirmObj);
                                outcome.set(PultResult.ok(opened
                                        ? "Открыт диалог подтверждения обновления на телефоне"
                                        : "Отправлено уведомление для установки обновления в 1 тап"));
                            }
                        } else if (status == 0) { // STATUS_SUCCESS
                            outcome.set(PultResult.ok("Приложение успешно обновлено"));
                        } else {
                            outcome.set(PultResult.fail("PackageInstaller status=" + status + (msg.isEmpty() ? "" : (": " + msg))));
                        }
                    } catch (Throwable err) {
                        outcome.set(PultResult.fail("Ошибка ответа PackageInstaller: " + err));
                    } finally {
                        try {
                            ctx.getClass().getMethod("unregisterReceiver", android.content.BroadcastReceiver.class)
                                    .invoke(ctx, this);
                        } catch (Throwable ignored) {
                        }
                        latch.countDown();
                    }
                }
            };

            try {
                Class<?> filterCls = Class.forName("android.content.IntentFilter");
                Object filter = filterCls.getConstructor(String.class).newInstance(action);
                if (android.os.Build.VERSION.SDK_INT >= 33) {
                    Method reg = ctx.getClass().getMethod(
                            "registerReceiver", android.content.BroadcastReceiver.class, filterCls, int.class);
                    reg.invoke(ctx, receiver, filter, Integer.valueOf(2)); // RECEIVER_EXPORTED for system PackageInstaller callback
                } else {
                    Method reg = ctx.getClass().getMethod(
                            "registerReceiver", android.content.BroadcastReceiver.class, filterCls);
                    reg.invoke(ctx, receiver, filter);
                }
            } catch (Throwable ignored) {
            }

            Class<?> intentCls = Class.forName("android.content.Intent");
            Object cbIntent = intentCls.getConstructor(String.class).newInstance(action);
            try {
                intentCls.getMethod("setPackage", String.class).invoke(cbIntent, ctx.getPackageName());
            } catch (Throwable ignored) {
            }
            Class<?> piCls = Class.forName("android.app.PendingIntent");
            int piFlags = 0x08000000; // FLAG_UPDATE_CURRENT
            if (android.os.Build.VERSION.SDK_INT >= 31) {
                piFlags |= 0x02000000; // FLAG_MUTABLE (required for PackageInstaller status extras)
            }
            Object pi = piCls.getMethod("getBroadcast", android.content.Context.class, int.class, intentCls, int.class)
                    .invoke(null, ctx, Integer.valueOf(sessionId), cbIntent, Integer.valueOf(piFlags));
            Object intentSender = piCls.getMethod("getIntentSender").invoke(pi);
            Class<?> senderCls = Class.forName("android.content.IntentSender");
            session.getClass().getMethod("commit", senderCls).invoke(session, intentSender);
            try {
                session.getClass().getMethod("close").invoke(session);
            } catch (Throwable ignored) {
            }
            latch.await(15, TimeUnit.SECONDS);
            return outcome.get();
        } catch (Throwable err) {
            return PultResult.fail("PackageInstaller failed: " + err);
        }
    }

    private static void promptUnknownSourcesPermission(android.content.Context ctx, String targetBuild) {
        try {
            Class<?> uriCls = Class.forName("android.net.Uri");
            Object uri = uriCls.getMethod("parse", String.class).invoke(null, "package:" + ctx.getPackageName());
            Class<?> intentCls = Class.forName("android.content.Intent");
            Object intent = intentCls.getConstructor(String.class, uriCls)
                    .newInstance("android.settings.MANAGE_UNKNOWN_APP_SOURCES", uri);
            intentCls.getMethod("addFlags", int.class).invoke(intent, Integer.valueOf(FLAG_ACTIVITY_NEW_TASK));
            postUpdateNotification(
                    ctx,
                    "Разрешите обновления для «" + appDisplayName() + "»",
                    "Включите установку из этого источника" + (targetBuild.isEmpty() ? "" : (" (" + targetBuild + ")")),
                    intent);
            Object liveAct = currentResumedActivity();
            if (liveAct != null) {
                try {
                    liveAct.getClass().getMethod("startActivity", intentCls).invoke(liveAct, intent);
                } catch (Throwable ignored) {
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void postUpdateNotification(
            android.content.Context ctx,
            String title,
            String body,
            Object launchIntent) {
        try {
            Object nm = ctx.getClass().getMethod("getSystemService", String.class).invoke(ctx, "notification");
            if (nm == null) return;
            String appName = PultPermissionBootstrap.resolveAppName(ctx);
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                Class<?> chClass = Class.forName("android.app.NotificationChannel");
                Object ch = chClass.getConstructor(String.class, CharSequence.class, int.class)
                        .newInstance(UPDATE_CHANNEL_ID, appName + " · Обновления", Integer.valueOf(4));
                nm.getClass().getMethod("createNotificationChannel", chClass).invoke(nm, ch);
            }
            Class<?> piCls = Class.forName("android.app.PendingIntent");
            Class<?> intentCls = Class.forName("android.content.Intent");
            int flags = 0x08000000 | (android.os.Build.VERSION.SDK_INT >= 23 ? 0x04000000 : 0);
            Object pi = piCls.getMethod("getActivity", android.content.Context.class, int.class, intentCls, int.class)
                    .invoke(null, ctx, Integer.valueOf(UPDATE_NOTIFICATION_ID), launchIntent, Integer.valueOf(flags));
            Class<?> bCls = Class.forName("android.app.Notification$Builder");
            Object builder = android.os.Build.VERSION.SDK_INT >= 26
                    ? bCls.getConstructor(android.content.Context.class, String.class).newInstance(ctx, UPDATE_CHANNEL_ID)
                    : bCls.getConstructor(android.content.Context.class).newInstance(ctx);
            bCls.getMethod("setContentTitle", CharSequence.class).invoke(builder, title);
            bCls.getMethod("setContentText", CharSequence.class).invoke(builder, body);
            bCls.getMethod("setSmallIcon", int.class).invoke(builder, Integer.valueOf(17301651));
            bCls.getMethod("setAutoCancel", boolean.class).invoke(builder, Boolean.TRUE);
            bCls.getMethod("setContentIntent", piCls).invoke(builder, pi);
            Object notif = bCls.getMethod("build").invoke(builder);
            Class<?> notifCls = Class.forName("android.app.Notification");
            nm.getClass().getMethod("notify", int.class, notifCls)
                    .invoke(nm, Integer.valueOf(UPDATE_NOTIFICATION_ID), notif);
        } catch (Throwable ignored) {
        }
    }

    private static File createTempApkFile(String name) throws Exception {
        Object app = currentApplication();
        File baseDir = null;
        if (app instanceof android.content.Context) {
            try {
                Object cd = app.getClass().getMethod("getCacheDir").invoke(app);
                if (cd instanceof File) baseDir = (File) cd;
            } catch (Throwable ignored) {
            }
        }
        if (baseDir == null) {
            baseDir = new File(System.getProperty("java.io.tmpdir", "/tmp"));
        }
        if (!baseDir.exists()) baseDir.mkdirs();
        File out = new File(baseDir, name);
        if (out.exists()) out.delete();
        return out;
    }

    private static void deleteQuietly(File f) {
        if (f == null) return;
        try {
            if (f.exists()) f.delete();
        } catch (Throwable ignored) {
        }
    }

    private static String getUpdatePrefString(android.content.Context ctx, String key) {
        try {
            Object prefs = ctx.getClass().getMethod("getSharedPreferences", String.class, int.class)
                    .invoke(ctx, UPDATE_PREFS, Integer.valueOf(0));
            if (prefs == null) return "";
            Object val = prefs.getClass().getMethod("getString", String.class, String.class)
                    .invoke(prefs, key, "");
            return val == null ? "" : String.valueOf(val);
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static long getUpdatePrefLong(android.content.Context ctx, String key) {
        try {
            Object prefs = ctx.getClass().getMethod("getSharedPreferences", String.class, int.class)
                    .invoke(ctx, UPDATE_PREFS, Integer.valueOf(0));
            if (prefs == null) return 0L;
            Object val = prefs.getClass().getMethod("getLong", String.class, long.class)
                    .invoke(prefs, key, Long.valueOf(0L));
            return val instanceof Long ? ((Long) val).longValue() : 0L;
        } catch (Throwable ignored) {
            return 0L;
        }
    }

    private static void setUpdatePref(android.content.Context ctx, String build, long atMs) {
        try {
            Object prefs = ctx.getClass().getMethod("getSharedPreferences", String.class, int.class)
                    .invoke(ctx, UPDATE_PREFS, Integer.valueOf(0));
            if (prefs == null) return;
            Object editor = prefs.getClass().getMethod("edit").invoke(prefs);
            if (editor == null) return;
            editor.getClass().getMethod("putString", String.class, String.class)
                    .invoke(editor, KEY_LAST_UPDATE_BUILD, build);
            editor.getClass().getMethod("putLong", String.class, long.class)
                    .invoke(editor, KEY_LAST_UPDATE_AT, Long.valueOf(atMs));
            editor.getClass().getMethod("apply").invoke(editor);
        } catch (Throwable ignored) {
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

    private static PultResult ring(int durationMs) {
        final int ms = clamp(durationMs, 500, 15000);
        try {
            Object app = currentApplication();
            if (app == null) return PultResult.fail("application context unavailable");
            try {
                Object am = app.getClass().getMethod("getSystemService", String.class).invoke(app, "audio");
                if (am != null) {
                    am.getClass().getMethod("getStreamVolume", int.class).invoke(am, Integer.valueOf(2));
                }
            } catch (Throwable ignored) {
            }
            Class<?> rmClass = Class.forName("android.media.RingtoneManager");
            Class<?> ctxClass = Class.forName("android.content.Context");
            Class<?> uriClass = Class.forName("android.net.Uri");
            Object uri = null;
            try {
                uri = rmClass.getMethod("getActualDefaultRingtoneUri", ctxClass, int.class)
                        .invoke(null, app, Integer.valueOf(1));
            } catch (Throwable ignored) {
            }
            if (uri == null) {
                uri = rmClass.getMethod("getDefaultUri", int.class).invoke(null, Integer.valueOf(1));
            }
            if (uri == null) {
                uri = rmClass.getMethod("getDefaultUri", int.class).invoke(null, Integer.valueOf(2));
            }
            if (uri == null) return PultResult.fail("ringtone uri unavailable");
            final Object rt = rmClass.getMethod("getRingtone", ctxClass, uriClass).invoke(null, app, uri);
            if (rt == null) return PultResult.fail("ringtone unavailable");
            rt.getClass().getMethod("play").invoke(rt);
            Thread stopper = new Thread(new Runnable() {
                public void run() {
                    try {
                        Thread.sleep(ms);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                    try {
                        rt.getClass().getMethod("stop").invoke(rt);
                    } catch (Throwable ignored) {
                    }
                }
            }, "pult-ring-stop");
            stopper.setDaemon(true);
            stopper.start();
            return PultResult.ok("ringing " + ms + "ms");
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static PultResult notificationsList() {
        if (!ShizukuBridge.isReady()) {
            return PultResult.fail("Чтение уведомлений требует Shizuku (uid 2000)");
        }
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                    new String[]{"dumpsys", "notification", "--noredact"}, 15);
            String dump = res.stdoutText();
            if (res.exitCode != 0 || dump.trim().isEmpty()) {
                res = ShizukuBridge.execText(new String[]{"dumpsys", "notification"}, 15);
                dump = res.stdoutText();
            }
            if (res.exitCode != 0 && dump.trim().isEmpty()) {
                return new PultResult(res.exitCode, "", res.stderr, "{}");
            }
            List<String[]> items = parseNotificationsDump(dump);
            StringBuilder stdout = new StringBuilder();
            StringBuilder json = new StringBuilder();
            json.append("{\"count\":").append(items.size()).append(",\"notifications\":[");
            for (int i = 0; i < items.size(); i++) {
                String[] it = items.get(i);
                if (i > 0) {
                    stdout.append('\n');
                    json.append(',');
                }
                stdout.append(it[0]).append(" | ").append(it[1]).append(" | ").append(it[2]);
                json.append("{\"packageName\":\"").append(PultClient.escape(it[0]))
                        .append("\",\"title\":\"").append(PultClient.escape(it[1]))
                        .append("\",\"text\":\"").append(PultClient.escape(it[2]))
                        .append("\"}");
            }
            json.append("]}");
            String text = items.isEmpty() ? "(нет активных уведомлений)" : stdout.toString();
            return new PultResult(0, text, "", json.toString());
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static List<String[]> parseNotificationsDump(String dump) {
        List<String[]> out = new ArrayList<String[]>();
        if (dump == null || dump.isEmpty()) return out;
        String[] lines = dump.split("\\r?\\n");
        String curPkg = null;
        String curTitle = "";
        String curText = "";
        String curBigText = "";
        boolean inRecord = false;
        for (int i = 0; i < lines.length; i++) {
            String raw = lines[i];
            String trimmed = raw.trim();
            if (trimmed.startsWith("Snoozed notifications")
                    || trimmed.startsWith("Historical notifications")
                    || trimmed.startsWith("Notification History")
                    || trimmed.startsWith("AggregatedStats")) {
                break;
            }
            if (trimmed.startsWith("NotificationRecord(")) {
                if (inRecord && curPkg != null && !curPkg.isEmpty()) {
                    out.add(new String[]{curPkg, curTitle, curText.isEmpty() ? curBigText : curText});
                    if (out.size() >= 50) return out;
                }
                inRecord = true;
                curPkg = extractDumpField(trimmed, "pkg=");
                curTitle = "";
                curText = "";
                curBigText = "";
                continue;
            }
            if (!inRecord) continue;
            if ((curPkg == null || curPkg.isEmpty()) && trimmed.startsWith("pkg=")) {
                curPkg = extractDumpField(trimmed, "pkg=");
            }
            if (curTitle.isEmpty() && trimmed.contains("android.title=")) {
                curTitle = extractExtraValue(trimmed, "android.title=");
            }
            if (curText.isEmpty() && trimmed.contains("android.text=")) {
                curText = extractExtraValue(trimmed, "android.text=");
            }
            if (curBigText.isEmpty() && trimmed.contains("android.bigText=")) {
                curBigText = extractExtraValue(trimmed, "android.bigText=");
            }
        }
        if (inRecord && curPkg != null && !curPkg.isEmpty() && out.size() < 50) {
            out.add(new String[]{curPkg, curTitle, curText.isEmpty() ? curBigText : curText});
        }
        return out;
    }

    private static String extractDumpField(String line, String key) {
        int pos = line.indexOf(key);
        if (pos < 0) return "";
        int start = pos + key.length();
        int end = start;
        while (end < line.length()) {
            char ch = line.charAt(end);
            if (ch == ' ' || ch == '\t' || ch == ')' || ch == ',') break;
            end++;
        }
        return line.substring(start, end).trim();
    }

    private static String extractExtraValue(String line, String key) {
        int pos = line.indexOf(key);
        if (pos < 0) return "";
        String val = line.substring(pos + key.length()).trim();
        if ("null".equals(val)) return "";
        int parenOpen = val.indexOf('(');
        if (parenOpen > 0 && parenOpen <= 24 && val.endsWith(")")) {
            String prefix = val.substring(0, parenOpen).trim();
            if ("String".equals(prefix) || "SpannableString".equals(prefix) || "CharSequence".equals(prefix)) {
                return val.substring(parenOpen + 1, val.length() - 1).trim();
            }
        }
        return val;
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
            String p = target.getPath();
            boolean sharedStorage = p.equals("/sdcard") || p.startsWith("/sdcard/")
                    || p.equals("/storage") || p.startsWith("/storage/");
            if (sharedStorage && ShizukuBridge.isReady()) {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"ls", "-la", p}, 15);
                String out = res.stdoutText();
                if (res.exitCode == 0) {
                    return new PultResult(0, out, res.stderr, parseLsEntriesJson(p, out));
                }
            }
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
                    StringBuilder json = new StringBuilder();
                    json.append("{\"path\":\"").append(PultClient.escape(target.getPath())).append("\",\"entries\":[");
                    sb.append(target.getPath()).append(" (").append(entries.length).append(")\n");
                    int limit = Math.min(entries.length, FILE_LIST_LIMIT);
                    for (int i = 0; i < limit; i++) {
                        File f = entries[i];
                        boolean isDir = f.isDirectory();
                        long size = isDir ? 0L : f.length();
                        if (isDir) sb.append("[dir] ").append(f.getName()).append("\n");
                        else sb.append("[file ").append(size).append(" B] ").append(f.getName()).append("\n");
                        if (i > 0) json.append(',');
                        json.append("{\"name\":\"").append(PultClient.escape(f.getName()))
                                .append("\",\"dir\":").append(isDir)
                                .append(",\"size\":").append(size).append('}');
                    }
                    json.append("]}");
                    if (entries.length > limit) sb.append("... ещё ").append(entries.length - limit).append("\n");
                    return new PultResult(0, sb.toString(), "", json.toString());
                }
            } else if (target.exists()) {
                String json = "{\"path\":\"" + PultClient.escape(target.getPath())
                        + "\",\"entries\":[{\"name\":\"" + PultClient.escape(target.getName())
                        + "\",\"dir\":false,\"size\":" + target.length() + "}]}";
                return new PultResult(0, "[file " + target.length() + " B] " + target.getName(), "", json);
            }
            if (ShizukuBridge.isReady()) {
                ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                        new String[]{"ls", "-la", target.getPath()}, 15);
                String out = res.stdoutText();
                String payload = res.exitCode == 0 ? parseLsEntriesJson(target.getPath(), out) : "{}";
                return new PultResult(res.exitCode, out, res.stderr, payload);
            }
            return PultResult.fail(target.exists() ? "cannot read directory: " + target.getPath() : "not found: " + target.getPath());
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }

    private static String parseLsEntriesJson(String dirPath, String lsOutput) {
        StringBuilder json = new StringBuilder();
        json.append("{\"path\":\"").append(PultClient.escape(dirPath)).append("\",\"entries\":[");
        if (lsOutput != null && !lsOutput.isEmpty()) {
            String[] lines = lsOutput.split("\\r?\\n");
            int count = 0;
            for (int i = 0; i < lines.length && count < FILE_LIST_LIMIT; i++) {
                String line = lines[i].trim();
                if (line.isEmpty() || line.startsWith("total ")) continue;
                char kind = line.charAt(0);
                if (kind != 'd' && kind != '-' && kind != 'l') continue;
                String[] cols = line.split("\\s+", 8);
                if (cols.length < 7) continue;
                String namePart = cols.length >= 8 ? cols[7] : cols[6];
                long size = 0L;
                for (int c = 3; c < cols.length - 1; c++) {
                    if (cols[c].matches("\\d+")) {
                        try {
                            size = Long.parseLong(cols[c]);
                        } catch (NumberFormatException ignored) {
                        }
                    }
                    if (cols[c].matches("\\d{4}-\\d{2}-\\d{2}") && c + 2 < cols.length) {
                        StringBuilder nb = new StringBuilder();
                        for (int k = c + 2; k < cols.length; k++) {
                            if (k > c + 2) nb.append(' ');
                            nb.append(cols[k]);
                        }
                        namePart = nb.toString();
                        break;
                    }
                }
                if (kind == 'l') {
                    int arrow = namePart.indexOf(" -> ");
                    if (arrow > 0) namePart = namePart.substring(0, arrow);
                }
                if (".".equals(namePart) || "..".equals(namePart) || namePart.isEmpty()) continue;
                boolean isDir = (kind == 'd' || kind == 'l');
                if (count > 0) json.append(',');
                json.append("{\"name\":\"").append(PultClient.escape(namePart))
                        .append("\",\"dir\":").append(isDir)
                        .append(",\"size\":").append(isDir ? 0L : size).append('}');
                count++;
            }
        }
        json.append("]}");
        return json.toString();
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
