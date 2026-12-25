package bot.grok.pult;

import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Comparator;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Действия по умолчанию для внедрённого SDK.
 * Без compile-time зависимости от android.jar: системные вызовы выполняются через reflection.
 *
 * Поддерживает:
 *   ping           -> pong injected
 *   list_apps      -> имя пакета приложения-хоста
 *   open_url       -> открыть http/https ссылку через ACTION_VIEW
 *   clipboard_get  -> прочитать буфер обмена (через главный Looper)
 *   clipboard_set  -> записать текст в буфер обмена (через главный Looper)
 *   file_list      -> список файлов внутри filesDir/cacheDir или по указанному пути
 *   shell          -> sh -c <command> с uid приложения (таймаут 30 с, gated Config.ALLOW_SHELL)
 */
public final class InjectedActions implements PultActions {

    private static final int FLAG_ACTIVITY_NEW_TASK = 0x10000000;
    private static final long SHELL_TIMEOUT_SECONDS = 30L;
    private static final int FILE_LIST_LIMIT = 200;

    public PultResult execute(String type, String payloadJson) throws Exception {
        if ("ping".equals(type)) return PultResult.ok("pong injected");
        if ("shell".equals(type)) {
            if (!Config.ALLOW_SHELL) return PultResult.fail("shell disabled (rebuild with --allow-shell)");
            return shell(commandOf(payloadJson));
        }
        if ("list_apps".equals(type)) return PultResult.ok(packageName());
        if ("open_url".equals(type)) return openUrl(strOf(payloadJson, "url"));
        if ("clipboard_get".equals(type)) return clipboardGet();
        if ("clipboard_set".equals(type)) return clipboardSet(strOf(payloadJson, "text"));
        if ("file_list".equals(type)) return fileList(strOf(payloadJson, "path"));
        return PultResult.fail("unsupported: " + type);
    }

    private static String strOf(String payloadJson, String key) {
        if (payloadJson == null) return null;
        String value = PultClient.jsonString(payloadJson, key);
        return value == null ? null : value;
    }

    /** Достаёт "command" из payload; терпимо к null/строке/объекту. */
    private static String commandOf(String payloadJson) {
        String command = strOf(payloadJson, "command");
        return command == null || command.isEmpty() ? null : command;
    }

    private static PultResult shell(String command) {
        if (command == null || command.isEmpty()) return PultResult.fail("empty command");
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

    private static PultResult fileList(String rawPath) {
        try {
            Object app = currentApplication();
            File filesDir = null;
            if (app != null) {
                Object fd = app.getClass().getMethod("getFilesDir").invoke(app);
                if (fd instanceof File) filesDir = (File) fd;
            }
            String req = rawPath == null ? "" : rawPath.trim();
            File target;
            if (req.isEmpty() || "~".equals(req)) {
                if (filesDir == null) return PultResult.fail("filesDir unavailable");
                target = filesDir;
            } else if ("cache".equals(req)) {
                if (app == null) return PultResult.fail("application context unavailable");
                Object cd = app.getClass().getMethod("getCacheDir").invoke(app);
                if (!(cd instanceof File)) return PultResult.fail("cacheDir unavailable");
                target = (File) cd;
            } else if (req.startsWith("/")) {
                target = new File(req);
            } else {
                if (filesDir == null) return PultResult.fail("filesDir unavailable");
                target = new File(filesDir, req);
            }
            if (!target.exists()) return PultResult.fail("not found: " + target.getPath());
            if (!target.isDirectory()) return PultResult.ok("[file " + target.length() + " B] " + target.getName());
            File[] entries = target.listFiles();
            if (entries == null) return PultResult.fail("cannot read directory: " + target.getPath());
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
                if (f.isDirectory()) {
                    sb.append("[dir] ").append(f.getName()).append("\n");
                } else {
                    sb.append("[file ").append(f.length()).append(" B] ").append(f.getName()).append("\n");
                }
            }
            if (entries.length > limit) {
                sb.append("... ещё ").append(entries.length - limit).append("\n");
            }
            return PultResult.ok(sb.toString());
        } catch (Throwable error) {
            return PultResult.fail(String.valueOf(error));
        }
    }
}
