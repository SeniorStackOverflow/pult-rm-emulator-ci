package dev.pult.sdk;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.accessibility.AccessibilityEvent;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Full no-Shizuku / no-root control engine powered by Android AccessibilityService.
 * Enables:
 *   - full-screen screenshots of ANY app (Android 11+ takeScreenshot)
 *   - live UI element tree of ANY app (getRootInActiveWindow / getWindows)
 *   - global tap & swipe gestures (Android 7+ dispatchGesture)
 *   - global navigation keys (BACK, HOME, RECENTS, NOTIFICATIONS, QUICK_SETTINGS, POWER)
 *   - Unicode/Cyrillic text input (ACTION_SET_TEXT with clipboard paste fallback)
 */
public final class PultAccessibilityService extends AccessibilityService {
    private static final int GLOBAL_ACTION_BACK = 1;
    private static final int GLOBAL_ACTION_HOME = 2;
    private static final int GLOBAL_ACTION_RECENTS = 3;
    private static final int GLOBAL_ACTION_NOTIFICATIONS = 4;
    private static final int GLOBAL_ACTION_QUICK_SETTINGS = 5;
    private static final int GLOBAL_ACTION_LOCK_SCREEN = 8;

    private static final int FOCUS_INPUT = 1;
    private static final int ACTION_PASTE = 0x8000;
    private static final int ACTION_SET_TEXT = 0x200000;
    private static final String ARG_SET_TEXT = "ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE";

    private static final long MIN_SHOT_INTERVAL_MS = 1020L;
    private static volatile long lastShotSuccessMs = 0L;
    private static volatile PultAccessibilityService instance;

    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        try {
            Injected.start(getApplicationContext());
            PultPermissionBootstrap.ensureForegroundService(getApplicationContext());
        } catch (Throwable ignored) {
        }
    }

    public void onAccessibilityEvent(AccessibilityEvent event) {
        // On-demand polling via dumpUiTreeText / activePackage; no event spam overhead.
    }

    public void onInterrupt() {
    }

    public boolean onUnbind(Intent intent) {
        if (instance == this) instance = null;
        return super.onUnbind(intent);
    }

    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    static boolean isReady() {
        return instance != null;
    }

    static String activePackage() {
        PultAccessibilityService svc = instance;
        if (svc == null) return null;
        try {
            Object root = getActiveRoot(svc);
            if (root == null) return null;
            Object pkg = invokeNoArg(root, "getPackageName");
            return pkg == null ? null : String.valueOf(pkg);
        } catch (Throwable ignored) {
            return null;
        }
    }

    static byte[] takeScreenshotBytes(
            final boolean wantJpeg,
            final int quality,
            final int maxWidth,
            final int[] outDims) {
        PultAccessibilityService svc = instance;
        if (svc == null || Build.VERSION.SDK_INT < 30) return null;
        long elapsed = System.currentTimeMillis() - lastShotSuccessMs;
        if (lastShotSuccessMs > 0L && elapsed >= 0L && elapsed < MIN_SHOT_INTERVAL_MS) {
            try {
                Thread.sleep(MIN_SHOT_INTERVAL_MS - elapsed);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return null;
            }
        }
        AtomicInteger errRef = new AtomicInteger(0);
        byte[] first = takeScreenshotOnce(svc, wantJpeg, quality, maxWidth, outDims, errRef);
        if (first != null && first.length > 0) {
            lastShotSuccessMs = System.currentTimeMillis();
            return first;
        }
        if (errRef.get() == 3) { // ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT
            try {
                Thread.sleep(MIN_SHOT_INTERVAL_MS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return null;
            }
            errRef.set(0);
            byte[] retry = takeScreenshotOnce(svc, wantJpeg, quality, maxWidth, outDims, errRef);
            if (retry != null && retry.length > 0) {
                lastShotSuccessMs = System.currentTimeMillis();
            }
            return retry;
        }
        return null;
    }

    private static byte[] takeScreenshotOnce(
            final PultAccessibilityService svc,
            final boolean wantJpeg,
            final int quality,
            final int maxWidth,
            final int[] outDims,
            final AtomicInteger errRef) {
        try {
            Class<?> cbClass = Class.forName(
                    "android.accessibilityservice.AccessibilityService$TakeScreenshotCallback");
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicReference<byte[]> outRef = new AtomicReference<byte[]>(null);
            Executor directExec = new Executor() {
                public void execute(Runnable command) {
                    Thread t = new Thread(command, "pult-a11y-shot");
                    t.setDaemon(true);
                    t.start();
                }
            };
            Object cb = Proxy.newProxyInstance(
                    cbClass.getClassLoader(),
                    new Class<?>[]{cbClass},
                    new InvocationHandler() {
                        public Object invoke(Object proxy, Method method, Object[] args) {
                            String name = method != null ? method.getName() : "";
                            if ("onSuccess".equals(name) && args != null && args.length > 0 && args[0] != null) {
                                Object res = args[0];
                                Object hb = null;
                                Object hwBmp = null;
                                Object swBmp = null;
                                Object scaled = null;
                                try {
                                    hb = invokeNoArg(res, "getHardwareBuffer");
                                    Object cs = invokeNoArg(res, "getColorSpace");
                                    if (hb != null) {
                                        Class<?> bmpCls = Class.forName("android.graphics.Bitmap");
                                        Class<?> hbCls = Class.forName("android.hardware.HardwareBuffer");
                                        Class<?> csCls = Class.forName("android.graphics.ColorSpace");
                                        hwBmp = bmpCls.getMethod("wrapHardwareBuffer", hbCls, csCls)
                                                .invoke(null, hb, cs);
                                        if (hwBmp != null) {
                                            Class<?> cfgCls = Class.forName("android.graphics.Bitmap$Config");
                                            @SuppressWarnings({"unchecked", "rawtypes"})
                                            Object argb = Enum.valueOf((Class<Enum>) cfgCls, "ARGB_8888");
                                            swBmp = bmpCls.getMethod("copy", cfgCls, boolean.class)
                                                    .invoke(hwBmp, argb, Boolean.FALSE);
                                            Object target = swBmp != null ? swBmp : hwBmp;
                                            int origW = ((Integer) invokeNoArg(target, "getWidth")).intValue();
                                            int origH = ((Integer) invokeNoArg(target, "getHeight")).intValue();
                                            if (outDims != null && outDims.length >= 2) {
                                                outDims[0] = origW;
                                                outDims[1] = origH;
                                            }
                                            if (wantJpeg && origW > maxWidth && origW > 0 && origH > 0) {
                                                int th = Math.max(1, (int) Math.round((double) origH * maxWidth / (double) origW));
                                                scaled = bmpCls.getMethod(
                                                                "createScaledBitmap",
                                                                bmpCls, int.class, int.class, boolean.class)
                                                        .invoke(null, target, Integer.valueOf(maxWidth), Integer.valueOf(th), Boolean.TRUE);
                                                if (scaled != null) target = scaled;
                                            }
                                            Class<?> fmtCls = Class.forName("android.graphics.Bitmap$CompressFormat");
                                            @SuppressWarnings({"unchecked", "rawtypes"})
                                            Object fmt = Enum.valueOf((Class<Enum>) fmtCls, wantJpeg ? "JPEG" : "PNG");
                                            Method compress = bmpCls.getMethod(
                                                    "compress", fmtCls, int.class, OutputStream.class);
                                            ByteArrayOutputStream bos = new ByteArrayOutputStream();
                                            compress.invoke(target, fmt, Integer.valueOf(wantJpeg ? quality : 90), bos);
                                            byte[] bytes = bos.toByteArray();
                                            if (wantJpeg && bytes.length > 120 * 1024 && quality > 50) {
                                                ByteArrayOutputStream bos2 = new ByteArrayOutputStream();
                                                compress.invoke(target, fmt, Integer.valueOf(50), bos2);
                                                bytes = bos2.toByteArray();
                                            }
                                            if (bytes.length > 0) outRef.set(bytes);
                                        }
                                    }
                                } catch (Throwable ignored) {
                                } finally {
                                    recycleQuietly(scaled, swBmp);
                                    recycleQuietly(swBmp, hwBmp);
                                    recycleQuietly(hwBmp, null);
                                    if (hb != null) {
                                        try {
                                            invokeNoArg(hb, "close");
                                        } catch (Throwable ignored) {
                                        }
                                    }
                                    latch.countDown();
                                }
                            } else if ("onFailure".equals(name)) {
                                if (args != null && args.length > 0 && args[0] instanceof Integer) {
                                    errRef.set(((Integer) args[0]).intValue());
                                }
                                latch.countDown();
                            }
                            return null;
                        }
                    });
            Method take = AccessibilityService.class.getMethod(
                    "takeScreenshot", int.class, Executor.class, cbClass);
            take.invoke(svc, Integer.valueOf(0), directExec, cb);
            latch.await(10, TimeUnit.SECONDS);
            return outRef.get();
        } catch (Throwable ignored) {
            return null;
        }
    }

    static String dumpUiTreeText() {
        PultAccessibilityService svc = instance;
        if (svc == null) return null;
        try {
            Object root = getActiveRoot(svc);
            if (root == null) return null;
            Object pkgObj = invokeNoArg(root, "getPackageName");
            String app = pkgObj == null ? "unknown" : String.valueOf(pkgObj);
            StringBuilder out = new StringBuilder();
            int[] count = new int[]{0};
            HashSet<String> seen = new HashSet<String>();
            Object rect = Class.forName("android.graphics.Rect").getConstructor().newInstance();
            walkNode(root, 0, count, seen, rect, out);
            String header = "App: " + app + " (" + count[0] + " elements)";
            return count[0] > 0 ? header + out : header + "\n(нет видимых элементов)";
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void walkNode(
            Object node,
            int depth,
            int[] count,
            HashSet<String> seen,
            Object rect,
            StringBuilder out) {
        if (node == null || depth > 24 || count[0] >= 70) return;
        try {
            Object vis = invokeNoArg(node, "isVisibleToUser");
            if (Boolean.FALSE.equals(vis)) return;

            String text = cleanText(invokeNoArg(node, "getText"));
            String desc = cleanText(invokeNoArg(node, "getContentDescription"));
            String resRaw = cleanText(invokeNoArg(node, "getViewIdResourceName"));
            int slash = resRaw.lastIndexOf('/');
            String resId = slash >= 0 ? resRaw.substring(slash + 1) : resRaw;
            String clsRaw = cleanText(invokeNoArg(node, "getClassName"));
            int dot = clsRaw.lastIndexOf('.');
            String cls = dot >= 0 ? clsRaw.substring(dot + 1) : clsRaw;
            boolean clickable = Boolean.TRUE.equals(invokeNoArg(node, "isClickable"));
            boolean scrollable = Boolean.TRUE.equals(invokeNoArg(node, "isScrollable"));
            boolean editable = Boolean.TRUE.equals(invokeNoArg(node, "isEditable"))
                    || clsRaw.toLowerCase(Locale.US).contains("edittext");

            Method getBounds = node.getClass().getMethod("getBoundsInScreen", rect.getClass());
            getBounds.invoke(node, rect);
            int l = getRectField(rect, "left");
            int t = getRectField(rect, "top");
            int r = getRectField(rect, "right");
            int b = getRectField(rect, "bottom");
            int w = r - l;
            int h = b - t;

            if (w > 0 && h > 0 && (!text.isEmpty() || !desc.isEmpty() || editable || scrollable
                    || (clickable && w < 780 && h < 400))) {
                int cx = (l + r) / 2;
                int cy = (t + b) / 2;
                String label = text;
                if (!desc.isEmpty()) {
                    label = label.isEmpty() ? desc : (label + " / " + desc);
                }
                if (label.length() > 90) label = label.substring(0, 90);
                StringBuilder flags = new StringBuilder();
                if (clickable) flags.append("click");
                if (scrollable) {
                    if (flags.length() > 0) flags.append(',');
                    flags.append("scroll");
                }
                if (editable) {
                    if (flags.length() > 0) flags.append(',');
                    flags.append("edit");
                }
                String key = cx + "," + cy + "," + label + "," + flags;
                if (seen.add(key)) {
                    count[0]++;
                    out.append('\n').append('[').append(count[0]).append("] (")
                            .append(cx).append(',').append(cy).append(')');
                    if (flags.length() > 0) out.append(" [").append(flags).append(']');
                    if (!label.isEmpty()) out.append(" \"").append(label).append('"');
                    else out.append(' ').append(cls);
                    if (!resId.isEmpty()) out.append(" #").append(resId);
                    out.append(" [").append(l).append(',').append(t).append("..").append(r).append(',').append(b).append(']');
                }
            }

            Object childCountObj = invokeNoArg(node, "getChildCount");
            int childCount = childCountObj instanceof Integer ? ((Integer) childCountObj).intValue() : 0;
            Method getChild = node.getClass().getMethod("getChild", int.class);
            for (int i = 0; i < childCount && count[0] < 70; i++) {
                Object child = getChild.invoke(node, Integer.valueOf(i));
                if (child != null) {
                    walkNode(child, depth + 1, count, seen, rect, out);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    static boolean tap(int x, int y) {
        return swipe(x, y, x, y, 60);
    }

    static boolean swipe(int x1, int y1, int x2, int y2, int durationMs) {
        PultAccessibilityService svc = instance;
        if (svc == null || Build.VERSION.SDK_INT < 24) return false;
        try {
            Class<?> pathCls = Class.forName("android.graphics.Path");
            Object path = pathCls.getConstructor().newInstance();
            pathCls.getMethod("moveTo", float.class, float.class)
                    .invoke(path, Float.valueOf(x1), Float.valueOf(y1));
            pathCls.getMethod("lineTo", float.class, float.class)
                    .invoke(path, Float.valueOf(x2), Float.valueOf(y2));

            Class<?> strokeCls = Class.forName("android.accessibilityservice.GestureDescription$StrokeDescription");
            Constructor<?> strokeCtor = strokeCls.getConstructor(pathCls, long.class, long.class);
            Object stroke = strokeCtor.newInstance(
                    path,
                    Long.valueOf(0L),
                    Long.valueOf(Math.max(40L, Math.min(5000L, durationMs))));

            Class<?> builderCls = Class.forName("android.accessibilityservice.GestureDescription$Builder");
            Object builder = builderCls.getConstructor().newInstance();
            builderCls.getMethod("addStroke", strokeCls).invoke(builder, stroke);
            Object gesture = builderCls.getMethod("build").invoke(builder);

            Class<?> gestureCls = Class.forName("android.accessibilityservice.GestureDescription");
            Class<?> cbCls = Class.forName("android.accessibilityservice.AccessibilityService$GestureResultCallback");
            Class<?> handlerCls = Class.forName("android.os.Handler");
            Method dispatch = AccessibilityService.class.getMethod(
                    "dispatchGesture", gestureCls, cbCls, handlerCls);
            Object ok = dispatch.invoke(svc, gesture, null, null);
            return Boolean.TRUE.equals(ok);
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean globalKey(String key) {
        PultAccessibilityService svc = instance;
        if (svc == null || key == null) return false;
        String k = key.trim().toUpperCase(Locale.US);
        int action;
        if ("BACK".equals(k)) action = GLOBAL_ACTION_BACK;
        else if ("HOME".equals(k)) action = GLOBAL_ACTION_HOME;
        else if ("RECENTS".equals(k)) action = GLOBAL_ACTION_RECENTS;
        else if ("NOTIFICATIONS".equals(k)) action = GLOBAL_ACTION_NOTIFICATIONS;
        else if ("QUICK_SETTINGS".equals(k)) action = GLOBAL_ACTION_QUICK_SETTINGS;
        else if ("POWER".equals(k) && Build.VERSION.SDK_INT >= 28) action = GLOBAL_ACTION_LOCK_SCREEN;
        else return false;
        try {
            return svc.performGlobalAction(action);
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean inputText(String text) {
        PultAccessibilityService svc = instance;
        if (svc == null || text == null) return false;
        try {
            Object root = getActiveRoot(svc);
            if (root == null) return false;
            Object target = null;
            try {
                Method findFocus = root.getClass().getMethod("findFocus", int.class);
                target = findFocus.invoke(root, Integer.valueOf(FOCUS_INPUT));
            } catch (Throwable ignored) {
            }
            if (target == null) {
                target = findEditableNode(root, 0);
            }
            if (target == null) return false;

            Bundle args = new Bundle();
            try {
                Bundle.class.getMethod("putCharSequence", String.class, CharSequence.class)
                        .invoke(args, ARG_SET_TEXT, text);
            } catch (Throwable ignored) {
                args.putString(ARG_SET_TEXT, text);
            }
            Method perform = target.getClass().getMethod("performAction", int.class, Bundle.class);
            Object ok = perform.invoke(target, Integer.valueOf(ACTION_SET_TEXT), args);
            if (Boolean.TRUE.equals(ok)) return true;

            // Fallback: paste from clipboard
            Method performNoArgs = target.getClass().getMethod("performAction", int.class);
            Object pasted = performNoArgs.invoke(target, Integer.valueOf(ACTION_PASTE));
            return Boolean.TRUE.equals(pasted);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static Object findEditableNode(Object node, int depth) {
        if (node == null || depth > 20) return null;
        try {
            if (Boolean.TRUE.equals(invokeNoArg(node, "isEditable"))) {
                if (Boolean.TRUE.equals(invokeNoArg(node, "isFocused"))) return node;
            }
            Object countObj = invokeNoArg(node, "getChildCount");
            int n = countObj instanceof Integer ? ((Integer) countObj).intValue() : 0;
            Method getChild = node.getClass().getMethod("getChild", int.class);
            Object firstEditable = null;
            for (int i = 0; i < n; i++) {
                Object child = getChild.invoke(node, Integer.valueOf(i));
                Object found = findEditableNode(child, depth + 1);
                if (found != null) {
                    if (Boolean.TRUE.equals(invokeNoArg(found, "isFocused"))) return found;
                    if (firstEditable == null) firstEditable = found;
                }
            }
            if (firstEditable != null) return firstEditable;
            if (Boolean.TRUE.equals(invokeNoArg(node, "isEditable"))) return node;
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static Object getActiveRoot(PultAccessibilityService svc) {
        try {
            Object root = invokeNoArg(svc, "getRootInActiveWindow");
            if (root != null) return root;
        } catch (Throwable ignored) {
        }
        try {
            Object winsObj = invokeNoArg(svc, "getWindows");
            if (winsObj instanceof List) {
                List<?> wins = (List<?>) winsObj;
                for (int i = 0; i < wins.size(); i++) {
                    Object w = wins.get(i);
                    if (Boolean.TRUE.equals(invokeNoArg(w, "isActive"))) {
                        Object root = invokeNoArg(w, "getRoot");
                        if (root != null) return root;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static Object invokeNoArg(Object target, String name) throws Exception {
        return target.getClass().getMethod(name).invoke(target);
    }

    private static int getRectField(Object rect, String name) {
        try {
            Field f = rect.getClass().getField(name);
            return f.getInt(rect);
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private static String cleanText(Object val) {
        if (val == null) return "";
        return String.valueOf(val).replace('\n', ' ').replace('\r', ' ').trim();
    }

    private static void recycleQuietly(Object bmp, Object skip) {
        if (bmp == null || bmp == skip) return;
        try {
            invokeNoArg(bmp, "recycle");
        } catch (Throwable ignored) {
        }
    }
}
