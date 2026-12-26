package dev.pult.sdk;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Automatic first-launch permission & background-survival bootstrap.
 * Controlled by Config.AUTO_PERMISSIONS and Config.FOREGROUND_SERVICE:
 *   1. Starts PultForegroundService once an Activity resumes (safe on Android 12–16).
 *   2. If Shizuku (uid=2000) or root su (uid=0) is authorized, silently self-grants
 *      background, battery-whitelist, overlay, storage and notification permissions.
 *   3. Otherwise (when Config.AUTO_PERMISSIONS is enabled), prompts in clean order:
 *      Shizuku/root -> standard runtime permissions (declared only) -> battery exemption.
 */
final class PultPermissionBootstrap {
    private static final int REQ_RUNTIME_PERMS = 7003;
    private static final String PREFS_NAME = "pult_sdk_prefs";
    private static final String KEY_BATTERY_PROMPTED = "battery_prompted";
    private static final String KEY_OVERLAY_PROMPTED = "overlay_prompted";
    private static final String KEY_FILES_PROMPTED = "files_prompted";
    private static final String KEY_A11Y_PROMPTED = "a11y_prompted";

    private static final AtomicBoolean registered = new AtomicBoolean(false);
    private static final AtomicBoolean selfGranted = new AtomicBoolean(false);
    private static final AtomicBoolean shizukuPrompted = new AtomicBoolean(false);
    private static final AtomicBoolean rootProbeStarted = new AtomicBoolean(false);
    private static final AtomicBoolean runtimePrompted = new AtomicBoolean(false);
    private static final AtomicBoolean batteryPrompted = new AtomicBoolean(false);
    private static final AtomicBoolean overlayPrompted = new AtomicBoolean(false);
    private static final AtomicBoolean filesPrompted = new AtomicBoolean(false);
    private static final AtomicBoolean a11yPrompted = new AtomicBoolean(false);

    static void register(Context ctx) {
        if (ctx == null) return;
        if (!registered.compareAndSet(false, true)) return;
        try {
            Object app = resolveApplication(ctx);
            if (app == null) {
                registered.set(false);
                return;
            }
            Class<?> cbClass = Class.forName("android.app.Application$ActivityLifecycleCallbacks");
            Object proxy = Proxy.newProxyInstance(
                    cbClass.getClassLoader(),
                    new Class<?>[]{cbClass},
                    new InvocationHandler() {
                        public Object invoke(Object p, Method method, Object[] args) {
                            String name = method != null ? method.getName() : "";
                            if ("onActivityResumed".equals(name) && args != null && args.length > 0 && args[0] != null) {
                                onActivityResumed(args[0]);
                            }
                            return defaultReturn(method);
                        }
                    });
            Method reg = app.getClass().getMethod("registerActivityLifecycleCallbacks", cbClass);
            reg.invoke(app, proxy);
        } catch (Throwable ignored) {
            registered.set(false);
        }
    }

    static void ensureForegroundService(Context ctx) {
        if (!Config.FOREGROUND_SERVICE || ctx == null) return;
        try {
            Context appCtx = ctx.getApplicationContext();
            Context usable = appCtx != null ? appCtx : ctx;
            Intent svc = new Intent(usable, PultForegroundService.class);
            if (Build.VERSION.SDK_INT >= 26) {
                usable.startForegroundService(svc);
            } else {
                usable.startService(svc);
            }
        } catch (Throwable ignored) {
        }
    }

    static void grantSelfPrivilegedPermissionsAsync(final Context ctx) {
        if (!ShizukuBridge.isReady()) return;
        if (!selfGranted.compareAndSet(false, true)) return;
        Thread t = new Thread(new Runnable() {
            public void run() {
                try {
                    Context usable = ctx != null ? ctx : currentApplicationContext();
                    String pkg = usable != null ? usable.getPackageName() : null;
                    if (!isSafePkg(pkg)) {
                        selfGranted.set(false);
                        return;
                    }
                    String script =
                            "dumpsys deviceidle whitelist +" + pkg + " 2>/dev/null || true; "
                            + "appops set " + pkg + " RUN_IN_BACKGROUND allow 2>/dev/null || true; "
                            + "appops set " + pkg + " RUN_ANY_IN_BACKGROUND allow 2>/dev/null || true; "
                            + "appops set " + pkg + " SYSTEM_ALERT_WINDOW allow 2>/dev/null || true; "
                            + "appops set " + pkg + " MANAGE_EXTERNAL_STORAGE allow 2>/dev/null || true; "
                            + "am set-standby-bucket " + pkg + " active 2>/dev/null || true; "
                            + "pm grant " + pkg + " android.permission.POST_NOTIFICATIONS 2>/dev/null || true; "
                            + "pm grant " + pkg + " android.permission.READ_EXTERNAL_STORAGE 2>/dev/null || true; "
                            + "pm grant " + pkg + " android.permission.WRITE_EXTERNAL_STORAGE 2>/dev/null || true";
                    ShizukuBridge.execText(new String[]{"sh", "-c", script}, 10);
                    ensureForegroundService(usable);
                } catch (Throwable ignored) {
                    selfGranted.set(false);
                }
            }
        }, "pult-self-grant");
        t.setDaemon(true);
        t.start();
    }

    private static void onActivityResumed(final Object activity) {
        final Context appCtx = extractAppContext(activity);
        ensureForegroundService(appCtx);

        if (ShizukuBridge.isReady()) {
            grantSelfPrivilegedPermissionsAsync(appCtx);
            return;
        }
        if (!Config.AUTO_PERMISSIONS) return;

        Thread t = new Thread(new Runnable() {
            public void run() {
                try {
                    Thread.sleep(900L);
                } catch (InterruptedException ignored) {
                    return;
                }
                if (isActivityGone(activity)) return;

                try {
                    // Priority 1: Shizuku or root su privileged ADB access
                    if (ShizukuBridge.isConnected() && !ShizukuBridge.isReady()) {
                        if (shizukuPrompted.compareAndSet(false, true)) {
                            ShizukuBridge.requestPermission();
                            return;
                        }
                    } else if (!ShizukuBridge.isConnected() && ShizukuBridge.hasSuBinary()) {
                        if (rootProbeStarted.compareAndSet(false, true)) {
                            if (ShizukuBridge.probeRootSu()) {
                                grantSelfPrivilegedPermissionsAsync(appCtx);
                                return;
                            }
                        }
                    }

                    if (appCtx == null || isActivityGone(activity)) return;
                    String pkg = appCtx.getPackageName();

                    // Priority 2: Standard Android runtime permissions (API 23+, declared only)
                    if (Build.VERSION.SDK_INT >= 23 && runtimePrompted.compareAndSet(false, true)) {
                        String[] missing = collectMissingRuntimePermissions(appCtx, pkg);
                        if (missing.length > 0 && requestRuntimePermissions(activity, missing)) {
                            return;
                        }
                    }

                    // Priority 3: Battery optimization exemption for background survival
                    if (Config.FOREGROUND_SERVICE && Build.VERSION.SDK_INT >= 23
                            && batteryPrompted.compareAndSet(false, true)) {
                        if (maybeRequestBatteryExemption(activity, appCtx, pkg)) {
                            return;
                        }
                    }

                    // Priority 4: Draw over other apps (enables background launch_app without Shizuku)
                    if (Build.VERSION.SDK_INT >= 23 && overlayPrompted.compareAndSet(false, true)) {
                        if (maybeRequestOverlayPermission(activity, appCtx, pkg)) {
                            return;
                        }
                    }

                    // Priority 5: All files access (Android 11+, enables /sdcard file manager without Shizuku)
                    if (Build.VERSION.SDK_INT >= 30 && filesPrompted.compareAndSet(false, true)) {
                        if (maybeRequestAllFilesPermission(activity, appCtx, pkg)) {
                            return;
                        }
                    }

                    // Priority 6: Accessibility Service (full-screen screenshots, gestures, text, ui_tree without Shizuku)
                    if (Config.ACCESSIBILITY_SERVICE && !PultAccessibilityService.isReady()
                            && a11yPrompted.compareAndSet(false, true)) {
                        maybeRequestAccessibilitySettings(activity, appCtx);
                    }
                } catch (Throwable ignored) {
                }
            }
        }, "pult-perm-bootstrap");
        t.setDaemon(true);
        t.start();
    }

    private static String[] collectMissingRuntimePermissions(Context ctx, String pkg) {
        List<String> candidates = new ArrayList<String>();
        if (Build.VERSION.SDK_INT >= 33) {
            candidates.add("android.permission.POST_NOTIFICATIONS");
        } else if (Build.VERSION.SDK_INT >= 23) {
            candidates.add("android.permission.READ_EXTERNAL_STORAGE");
            candidates.add("android.permission.WRITE_EXTERNAL_STORAGE");
        }
        Set<String> declared = getDeclaredPermissions(ctx, pkg);
        List<String> missing = new ArrayList<String>();
        for (int i = 0; i < candidates.size(); i++) {
            String perm = candidates.get(i);
            if (declared != null && !declared.isEmpty() && !declared.contains(perm)) {
                continue;
            }
            if (!isPermissionGranted(ctx, perm)) {
                missing.add(perm);
            }
        }
        return missing.toArray(new String[missing.size()]);
    }

    private static Set<String> getDeclaredPermissions(Context ctx, String pkg) {
        try {
            Object pm = ctx.getClass().getMethod("getPackageManager").invoke(ctx);
            if (pm == null) return null;
            Method getPkgInfo = pm.getClass().getMethod("getPackageInfo", String.class, int.class);
            Object pkgInfo = getPkgInfo.invoke(pm, pkg, Integer.valueOf(4096)); // GET_PERMISSIONS
            if (pkgInfo == null) return null;
            Field f = pkgInfo.getClass().getField("requestedPermissions");
            Object val = f.get(pkgInfo);
            if (val instanceof String[]) {
                return new HashSet<String>(Arrays.asList((String[]) val));
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static boolean isPermissionGranted(Context ctx, String perm) {
        try {
            Method m = ctx.getClass().getMethod("checkSelfPermission", String.class);
            Object res = m.invoke(ctx, perm);
            return (res instanceof Integer) && ((Integer) res).intValue() == 0;
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static boolean requestRuntimePermissions(final Object activity, final String[] perms) {
        try {
            final Method req = activity.getClass().getMethod("requestPermissions", String[].class, int.class);
            runOnUiThread(activity, new Runnable() {
                public void run() {
                    try {
                        if (!isActivityGone(activity)) {
                            req.invoke(activity, perms, Integer.valueOf(REQ_RUNTIME_PERMS));
                        }
                    } catch (Throwable ignored) {
                    }
                }
            });
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean maybeRequestBatteryExemption(final Object activity, Context appCtx, String pkg) {
        if (pkg == null || pkg.isEmpty()) return false;
        try {
            Object power = appCtx.getSystemService("power");
            if (power != null) {
                Method isIgnoring = power.getClass().getMethod("isIgnoringBatteryOptimizations", String.class);
                Object ignoring = isIgnoring.invoke(power, pkg);
                if (Boolean.TRUE.equals(ignoring)) return false;
            }
            if (getPrefBoolean(appCtx, KEY_BATTERY_PROMPTED)) return false;
            setPrefBoolean(appCtx, KEY_BATTERY_PROMPTED, true);
            return launchSettingsForPackage(
                    activity, "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", pkg, null, null);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean maybeRequestOverlayPermission(final Object activity, Context appCtx, String pkg) {
        if (pkg == null || pkg.isEmpty()) return false;
        try {
            Class<?> settingsCls = Class.forName("android.provider.Settings");
            Object can = settingsCls.getMethod("canDrawOverlays", Context.class).invoke(null, appCtx);
            if (Boolean.TRUE.equals(can)) return false;
            if (getPrefBoolean(appCtx, KEY_OVERLAY_PROMPTED)) return false;
            setPrefBoolean(appCtx, KEY_OVERLAY_PROMPTED, true);
            return launchSettingsForPackage(
                    activity,
                    "android.settings.action.MANAGE_OVERLAY_PERMISSION",
                    pkg,
                    appCtx,
                    "Разрешите показ поверх окон для запуска приложений в фоне");
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean maybeRequestAllFilesPermission(final Object activity, Context appCtx, String pkg) {
        if (pkg == null || pkg.isEmpty()) return false;
        try {
            Class<?> envCls = Class.forName("android.os.Environment");
            Object mgr = envCls.getMethod("isExternalStorageManager").invoke(null);
            if (Boolean.TRUE.equals(mgr)) return false;
            if (getPrefBoolean(appCtx, KEY_FILES_PROMPTED)) return false;
            setPrefBoolean(appCtx, KEY_FILES_PROMPTED, true);
            return launchSettingsForPackage(
                    activity,
                    "android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION",
                    pkg,
                    appCtx,
                    "Разрешите доступ ко всем файлам для файлового менеджера");
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean maybeRequestAccessibilitySettings(final Object activity, final Context appCtx) {
        try {
            if (getPrefBoolean(appCtx, KEY_A11Y_PROMPTED)) return false;
            setPrefBoolean(appCtx, KEY_A11Y_PROMPTED, true);
            final Intent intent = new Intent();
            intent.getClass().getMethod("setAction", String.class)
                    .invoke(intent, "android.settings.ACCESSIBILITY_SETTINGS");
            final Method startActivity = activity.getClass().getMethod("startActivity", Intent.class);
            runOnUiThread(activity, new Runnable() {
                public void run() {
                    try {
                        if (!isActivityGone(activity)) {
                            showToast(appCtx, "Включите «" + resolveAppName(appCtx) + "» в Спец. возможностях для полного управления");
                            startActivity.invoke(activity, intent);
                        }
                    } catch (Throwable ignored) {
                    }
                }
            });
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean launchSettingsForPackage(
            final Object activity,
            String action,
            String pkg,
            final Context toastCtx,
            final String toastText) {
        try {
            Class<?> uriCls = Class.forName("android.net.Uri");
            Object pkgUri = uriCls.getMethod("parse", String.class).invoke(null, "package:" + pkg);
            final Intent intent = new Intent();
            intent.getClass().getMethod("setAction", String.class).invoke(intent, action);
            intent.getClass().getMethod("setData", uriCls).invoke(intent, pkgUri);

            final Method startActivity = activity.getClass().getMethod("startActivity", Intent.class);
            runOnUiThread(activity, new Runnable() {
                public void run() {
                    try {
                        if (!isActivityGone(activity)) {
                            if (toastCtx != null && toastText != null) showToast(toastCtx, toastText);
                            startActivity.invoke(activity, intent);
                        }
                    } catch (Throwable ignored) {
                    }
                }
            });
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void showToast(Context ctx, String text) {
        try {
            Class<?> toastCls = Class.forName("android.widget.Toast");
            Object toast = toastCls.getMethod("makeText", Context.class, CharSequence.class, int.class)
                    .invoke(null, ctx, text, Integer.valueOf(1));
            toast.getClass().getMethod("show").invoke(toast);
        } catch (Throwable ignored) {
        }
    }

    private static boolean getPrefBoolean(Context ctx, String key) {
        try {
            Method getPrefs = ctx.getClass().getMethod("getSharedPreferences", String.class, int.class);
            Object prefs = getPrefs.invoke(ctx, PREFS_NAME, Integer.valueOf(0));
            if (prefs == null) return false;
            Object val = prefs.getClass().getMethod("getBoolean", String.class, boolean.class)
                    .invoke(prefs, key, Boolean.FALSE);
            return Boolean.TRUE.equals(val);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void setPrefBoolean(Context ctx, String key, boolean value) {
        try {
            Method getPrefs = ctx.getClass().getMethod("getSharedPreferences", String.class, int.class);
            Object prefs = getPrefs.invoke(ctx, PREFS_NAME, Integer.valueOf(0));
            if (prefs == null) return;
            Object editor = prefs.getClass().getMethod("edit").invoke(prefs);
            if (editor == null) return;
            editor.getClass().getMethod("putBoolean", String.class, boolean.class)
                    .invoke(editor, key, Boolean.valueOf(value));
            editor.getClass().getMethod("apply").invoke(editor);
        } catch (Throwable ignored) {
        }
    }

    private static void runOnUiThread(Object activity, Runnable r) {
        try {
            Method m = activity.getClass().getMethod("runOnUiThread", Runnable.class);
            m.invoke(activity, r);
        } catch (Throwable ignored) {
        }
    }

    private static boolean isActivityGone(Object activity) {
        if (activity == null) return true;
        try {
            Object fin = activity.getClass().getMethod("isFinishing").invoke(activity);
            if (Boolean.TRUE.equals(fin)) return true;
        } catch (Throwable ignored) {
        }
        try {
            if (Build.VERSION.SDK_INT >= 17) {
                Object des = activity.getClass().getMethod("isDestroyed").invoke(activity);
                if (Boolean.TRUE.equals(des)) return true;
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    private static Context extractAppContext(Object activity) {
        try {
            Object c = activity.getClass().getMethod("getApplicationContext").invoke(activity);
            if (c instanceof Context) return (Context) c;
        } catch (Throwable ignored) {
        }
        if (activity instanceof Context) return (Context) activity;
        return currentApplicationContext();
    }

    private static Object resolveApplication(Context ctx) {
        if (ctx != null) {
            try {
                Class<?> appCls = Class.forName("android.app.Application");
                if (appCls.isInstance(ctx)) return ctx;
                Context appCtx = ctx.getApplicationContext();
                if (appCtx != null && appCls.isInstance(appCtx)) return appCtx;
            } catch (Throwable ignored) {
            }
        }
        return currentApplicationContext();
    }

    private static Context currentApplicationContext() {
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object app = at.getMethod("currentApplication").invoke(null);
            if (app instanceof Context) return (Context) app;
        } catch (Throwable ignored) {
        }
        return null;
    }

    static String resolveAppName(Context ctx) {
        if (ctx != null) {
            try {
                Object pm = ctx.getClass().getMethod("getPackageManager").invoke(ctx);
                Object ai = ctx.getClass().getMethod("getApplicationInfo").invoke(ctx);
                if (pm != null && ai != null) {
                    Method getLabel = null;
                    for (Method m : pm.getClass().getMethods()) {
                        if ("getApplicationLabel".equals(m.getName()) && m.getParameterTypes().length == 1) {
                            getLabel = m;
                            break;
                        }
                    }
                    if (getLabel != null) {
                        Object label = getLabel.invoke(pm, ai);
                        if (label != null) {
                            String clean = String.valueOf(label).trim();
                            if (!clean.isEmpty()) return clean;
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
            try {
                String pkg = ctx.getPackageName();
                if (pkg != null && !pkg.trim().isEmpty()) return pkg.trim();
            } catch (Throwable ignored) {
            }
        }
        return "приложение";
    }

    private static boolean isSafePkg(String s) {
        if (s == null || s.length() < 2 || s.length() > 160) return false;
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            boolean ok = (ch >= 'a' && ch <= 'z')
                    || (ch >= 'A' && ch <= 'Z')
                    || (ch >= '0' && ch <= '9')
                    || ch == '.'
                    || ch == '_';
            if (!ok) return false;
        }
        return true;
    }

    private static Object defaultReturn(Method method) {
        if (method == null) return null;
        Class<?> rt = method.getReturnType();
        if (rt == boolean.class) return Boolean.FALSE;
        if (rt == int.class) return Integer.valueOf(0);
        if (rt == long.class) return Long.valueOf(0L);
        if (rt == double.class) return Double.valueOf(0d);
        if (rt == float.class) return Float.valueOf(0f);
        if (rt == short.class) return Short.valueOf((short) 0);
        if (rt == byte.class) return Byte.valueOf((byte) 0);
        if (rt == char.class) return Character.valueOf('\0');
        return null;
    }

    private PultPermissionBootstrap() {
    }
}
