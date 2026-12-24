package bot.grok.pult;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Random;
import java.util.Set;

/**
 * Embeddable Пульт client for an Android app the developer controls.
 *
 * The host app must obtain explicit user consent before calling {@link #start()}.
 * The client never starts itself, never reads the panel password, and authenticates
 * only with the per-device bearer token issued by the panel.
 *
 * No third-party libraries. Uses HttpURLConnection, which is available on Android
 * and on a plain JVM.
 */
public final class PultClient {
    public static final String VERSION = "2.0.0";
    private static final int MAX_DEDUP = 256;
    private static final long MIN_BACKOFF_MS = 1000L;
    private static final long MAX_BACKOFF_MS = 30000L;
    private static final int JITTER_MS = 500;

    private final String baseUrl;
    private final String token;
    private final boolean userConsent;
    private final PultActions actions;
    private final Set<String> seenCommandIds = new LinkedHashSet<String>();
    private final Random random = new Random();
    private volatile boolean running;
    private Thread worker;

    public PultClient(String baseUrl, String deviceToken, boolean userConsent, PultActions actions) {
        if (baseUrl == null || baseUrl.trim().isEmpty()) throw new IllegalArgumentException("baseUrl");
        if (deviceToken == null || deviceToken.trim().isEmpty()) throw new IllegalArgumentException("deviceToken");
        if (actions == null) throw new IllegalArgumentException("actions");
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
        this.token = deviceToken;
        this.userConsent = userConsent;
        this.actions = actions;
    }

    public synchronized void start() {
        if (!userConsent) {
            throw new IllegalStateException("Пульт SDK starts only after explicit user consent");
        }
        if (running) return;
        running = true;
        worker = new Thread(this::loop, "pult-client");
        worker.setDaemon(true);
        worker.start();
    }

    public synchronized void stop() {
        running = false;
        if (worker != null) worker.interrupt();
    }

    public boolean isRunning() {
        return running;
    }

    private boolean rememberCommandId(String id) {
        if (id == null || id.isEmpty()) return false;
        synchronized (seenCommandIds) {
            if (seenCommandIds.contains(id)) return true;
            seenCommandIds.add(id);
            while (seenCommandIds.size() > MAX_DEDUP) {
                Iterator<String> it = seenCommandIds.iterator();
                if (it.hasNext()) {
                    it.next();
                    it.remove();
                } else {
                    break;
                }
            }
            return false;
        }
    }

    private void loop() {
        long lastBeat = 0L;
        long backoffMs = 0L;
        while (running) {
            try {
                long now = System.currentTimeMillis();
                if (now - lastBeat >= 8000L) {
                    heartbeat();
                    lastBeat = now;
                    backoffMs = 0L;
                }
                String commandJson = nextCommand();
                backoffMs = 0L;
                if (commandJson == null) continue;
                String id = jsonString(commandJson, "id");
                if (rememberCommandId(id)) continue;
                String type = jsonString(commandJson, "type");
                String payload = jsonObject(commandJson, "payload");
                PultActions.PultResult result;
                try {
                    result = actions.execute(type, payload);
                } catch (Exception error) {
                    result = PultActions.PultResult.fail(error.getMessage());
                }
                report(id, result);
            } catch (AuthRevokedException revoked) {
                running = false;
                return;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            } catch (Exception error) {
                backoffMs = backoffMs == 0L ? MIN_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, backoffMs * 2L);
                long sleepMs = backoffMs + random.nextInt(JITTER_MS + 1);
                try {
                    Thread.sleep(sleepMs);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    public void heartbeat() throws Exception {
        String body = "{"
            + "\"model\":\"Pult SDK\","
            + "\"os\":{\"name\":\"Android\",\"version\":\"" + escape(androidRelease()) + "\"},"
            + "\"capabilities\":[\"sdk\",\"android\"],"
            + "\"agentVersion\":\"" + VERSION + "\","
            + "\"activeApp\":\"sdk\""
            + "}";
        Response response = request("POST", "/api/device/heartbeat", body, 20000);
        if (response.status == 401 || response.status == 403) {
            throw new AuthRevokedException("heartbeat HTTP " + response.status);
        }
        if (response.status >= 400) throw new IllegalStateException("heartbeat HTTP " + response.status);
    }

    private String nextCommand() throws Exception {
        Response response = request("GET", "/api/device/commands/next?wait=10", null, 25000);
        if (response.status == 401 || response.status == 403) {
            throw new AuthRevokedException("poll HTTP " + response.status);
        }
        if (response.status >= 400) throw new IllegalStateException("poll HTTP " + response.status);
        String command = jsonObject(response.body, "command");
        if (command == null || command.equals("null") || !command.contains("\"id\"")) return null;
        return command;
    }

    private void report(String id, PultActions.PultResult result) throws Exception {
        String body = "{"
            + "\"exitCode\":" + result.exitCode + ","
            + "\"stdout\":\"" + escape(clip(result.stdout)) + "\","
            + "\"stderr\":\"" + escape(clip(result.stderr)) + "\","
            + "\"payload\":" + (result.payloadJson == null || result.payloadJson.isEmpty() ? "{}" : result.payloadJson)
            + "}";
        Response response = request("POST", "/api/device/commands/" + id + "/result", body, 20000);
        if (response.status == 401 || response.status == 403) {
            throw new AuthRevokedException("result HTTP " + response.status);
        }
        if (response.status >= 400) throw new IllegalStateException("result HTTP " + response.status);
    }

    private Response request(String method, String path, String body, int timeoutMs) throws Exception {
        Exception last = null;
        for (int attempt = 0; attempt < 4; attempt++) {
            HttpURLConnection connection = null;
            try {
                URL url = new URL(baseUrl + path);
                connection = (HttpURLConnection) url.openConnection();
                connection.setRequestMethod(method);
                connection.setConnectTimeout(timeoutMs);
                connection.setReadTimeout(timeoutMs);
                connection.setRequestProperty("Authorization", "Bearer " + token);
                connection.setRequestProperty("Accept", "application/json");
                connection.setRequestProperty("User-Agent", "pult-sdk/" + VERSION);
                if (body != null) {
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json");
                    OutputStream out = connection.getOutputStream();
                    out.write(bytes);
                    out.close();
                }
                int status = connection.getResponseCode();
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String text = readAll(stream);
                if (status >= 500 && attempt < 3) {
                    Thread.sleep(400L * (1L << attempt));
                    continue;
                }
                return new Response(status, text);
            } catch (InterruptedException interrupted) {
                throw interrupted;
            } catch (Exception error) {
                last = error;
                if (attempt < 3) {
                    Thread.sleep(400L * (1L << attempt));
                }
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw last == null ? new IllegalStateException("network") : last;
    }

    private static String androidRelease() {
        try {
            Class<?> build = Class.forName("android.os.Build$VERSION");
            Object release = build.getField("RELEASE").get(null);
            return release == null ? "unknown" : String.valueOf(release);
        } catch (Throwable ignored) {
            String override = System.getProperty("pult.android.release");
            return override == null || override.isEmpty() ? System.getProperty("java.version", "jvm") : override;
        }
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = stream.read(buf)) >= 0) out.write(buf, 0, n);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    static String escape(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch == '\\' || ch == '"') out.append('\\').append(ch);
            else if (ch == '\n') out.append("\\n");
            else if (ch == '\r') out.append("\\r");
            else if (ch == '\t') out.append("\\t");
            else if (ch < 32) out.append(' ');
            else out.append(ch);
        }
        return out.toString();
    }

    private static String clip(String value) {
        if (value == null) return "";
        return value.length() <= 30000 ? value : value.substring(0, 30000);
    }

    static String jsonString(String json, String key) {
        if (json == null || key == null) return "";
        String needle = "\"" + key + "\"";
        int at = json.indexOf(needle);
        if (at < 0) return "";
        int colon = json.indexOf(':', at + needle.length());
        if (colon < 0) return "";
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= json.length() || json.charAt(i) != '"') return "";
        StringBuilder out = new StringBuilder();
        for (int j = i + 1; j < json.length(); j++) {
            char ch = json.charAt(j);
            if (ch == '\\' && j + 1 < json.length()) {
                char next = json.charAt(j + 1);
                if (next == '"' || next == '\\' || next == '/') out.append(next);
                else if (next == 'b') out.append('\b');
                else if (next == 'f') out.append('\f');
                else if (next == 'n') out.append('\n');
                else if (next == 'r') out.append('\r');
                else if (next == 't') out.append('\t');
                else if (next == 'u' && j + 5 < json.length()) {
                    String hex = json.substring(j + 2, j + 6);
                    try {
                        out.append((char) Integer.parseInt(hex, 16));
                        j += 4;
                    } catch (NumberFormatException ignored) {
                        out.append(next);
                    }
                } else {
                    out.append(next);
                }
                j++;
            } else if (ch == '"') {
                break;
            } else {
                out.append(ch);
            }
        }
        return out.toString();
    }

    static String jsonObject(String json, String key) {
        if (json == null || key == null) return null;
        String needle = "\"" + key + "\"";
        int at = json.indexOf(needle);
        if (at < 0) return null;
        int colon = json.indexOf(':', at + needle.length());
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= json.length()) return null;
        if (json.startsWith("null", i)) return "null";
        char open = json.charAt(i);
        if (open != '{' && open != '[') return null;
        char close = open == '{' ? '}' : ']';
        int depth = 0;
        boolean inString = false;
        boolean escaped = false;
        for (int j = i; j < json.length(); j++) {
            char ch = json.charAt(j);
            if (inString) {
                if (escaped) escaped = false;
                else if (ch == '\\') escaped = true;
                else if (ch == '"') inString = false;
                continue;
            }
            if (ch == '"') {
                inString = true;
                continue;
            }
            if (ch == open) depth++;
            if (ch == close) {
                depth--;
                if (depth == 0) return json.substring(i, j + 1);
            }
        }
        return null;
    }

    private static final class AuthRevokedException extends IllegalStateException {
        AuthRevokedException(String message) {
            super(message);
        }
    }

    private static final class Response {
        final int status;
        final String body;
        Response(int status, String body) {
            this.status = status;
            this.body = body == null ? "" : body;
        }
    }
}
