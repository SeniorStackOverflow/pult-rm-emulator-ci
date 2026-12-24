package bot.grok.pult;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/**
 * Действия по умолчанию для внедрённого SDK.
 * Расширяется под свою задачу: допишите ветку в execute().
 *
 * Поддерживает:
 *   ping       -> pong
 *   shell      -> sh -c <command> с uid приложения (без root-доступа)
 *   list_apps  -> имя пакета приложения-хоста
 */
public final class InjectedActions implements PultActions {

    public PultResult execute(String type, String payloadJson) throws Exception {
        if ("ping".equals(type)) return PultResult.ok("pong injected");
        if ("shell".equals(type)) {
            if (!Config.ALLOW_SHELL) return PultResult.fail("shell disabled (rebuild with --allow-shell)");
            return shell(commandOf(payloadJson));
        }
        if ("list_apps".equals(type)) return PultResult.ok(packageName());
        return PultResult.fail("unsupported: " + type);
    }

    /** Достаёт "command" из payload; терпимо к null/строке/объекту. */
    private static String commandOf(String payloadJson) {
        if (payloadJson == null) return null;
        String command = PultClient.jsonString(payloadJson, "command");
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
            int code = p.waitFor();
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

    private static String packageName() {
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object app = at.getMethod("currentApplication").invoke(null);
            if (app == null) return "unknown";
            Object name = app.getClass().getMethod("getPackageName").invoke(app);
            return String.valueOf(name);
        } catch (Throwable ignored) {
            return "unknown";
        }
    }
}
