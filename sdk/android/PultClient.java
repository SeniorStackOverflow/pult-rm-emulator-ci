package dev.pult.sdk;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Random;
import java.util.Set;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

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
    public static final String VERSION = "2.2.0";
    private static final int MAX_DEDUP = 256;
    private static final long MIN_BACKOFF_MS = 1000L;
    private static final long MAX_BACKOFF_MS = 300_000L;
    private static final long HEARTBEAT_ACTIVE_MS = 20_000L;
    private static final long HEARTBEAT_IDLE_MS = 60_000L;
    private static final long ACTIVE_COMMAND_WINDOW_MS = 60_000L;
    private static final int POLL_WAIT_ACTIVE_SEC = 20;
    private static final int POLL_WAIT_IDLE_SEC = 25;
    private static final long IDLE_POLL_PAUSE_MS = 10_000L;
    private static final int JITTER_MS = 500;
    private static final int MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
    private static final int MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
    private static final int MAX_JSON_DOWNLOAD_BYTES = 15 * 1024 * 1024;
    private static final long OFFLINE_SLEEP_MS = 300_000L;
    private static final int SERVER_DISCOVERY_UDP_PORT = 17656;
    private static final long SERVER_DISCOVERY_THROTTLE_MS = 300_000L;
    private static final char[] B64_CHARS =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    /** Optional hook so host apps / injected bridges can report dynamic capabilities in heartbeat. */
    public interface CapabilityProvider {
        String[] capabilities();
    }

    /** Optional hook to report the foreground package name in heartbeat. */
    public interface ActiveAppProvider {
        String activeApp();
    }

    /** Optional hook to advertise this device's direct P2P HTTP endpoint in heartbeat. */
    public interface P2pEndpointProvider {
        String p2pEndpoint();
    }

    /** Optional hook invoked when server reports a newer patched APK for this device. */
    public interface UpdateHandler {
        void onUpdateAvailable(String jobId, String sdkBuild, String downloadPath, String sha256, long sizeBytes);
    }

    private volatile String baseUrl;
    private final java.util.List<String> peerUrls = new java.util.ArrayList<String>();
    private int peerIndex = 0;
    private final String token;
    private final boolean userConsent;
    private final PultActions actions;
    private volatile CapabilityProvider capabilityProvider;
    private volatile ActiveAppProvider activeAppProvider;
    private volatile P2pEndpointProvider p2pEndpointProvider;
    private volatile UpdateHandler updateHandler;
    private volatile String agentVersionOverride;
    private final Set<String> seenCommandIds = new LinkedHashSet<String>();
    private final Random random = new Random();
    private final Object netLock = new Object();
    private volatile boolean networkAvailable = true;
    private volatile boolean networkWoken = false;
    private volatile boolean activeListenerRegistered = false;
    private volatile long lastServerDiscoveryMs = 0L;
    private volatile boolean running;
    private Thread worker;

    public void setCapabilityProvider(CapabilityProvider provider) {
        this.capabilityProvider = provider;
    }

    public void setActiveAppProvider(ActiveAppProvider provider) {
        this.activeAppProvider = provider;
    }

    public void setP2pEndpointProvider(P2pEndpointProvider provider) {
        this.p2pEndpointProvider = provider;
    }

    public void setUpdateHandler(UpdateHandler handler) {
        this.updateHandler = handler;
    }

    public void setAgentVersionOverride(String version) {
        this.agentVersionOverride = version;
    }

    private String effectiveAgentVersion() {
        String ov = this.agentVersionOverride;
        return (ov != null && !ov.trim().isEmpty()) ? ov.trim() : VERSION;
    }

    public synchronized void mergePeers(String[] urls) {
        if (urls == null) return;
        for (int i = 0; i < urls.length; i++) {
            String u = normalizeBaseUrl(urls[i]);
            if (u != null && !peerUrls.contains(u) && peerUrls.size() < 12) {
                peerUrls.add(u);
            }
        }
    }

    private synchronized String currentBaseUrl() {
        return this.baseUrl;
    }

    private synchronized void rotatePeer() {
        if (peerUrls.size() <= 1) return;
        peerIndex = (peerIndex + 1) % peerUrls.size();
        this.baseUrl = peerUrls.get(peerIndex);
    }

    private void discoverLanServerPeers() {
        if (!isAndroidInteractive()) return;
        long now = System.currentTimeMillis();
        if (now - lastServerDiscoveryMs < SERVER_DISCOVERY_THROTTLE_MS) return;
        lastServerDiscoveryMs = now;
        if (token == null || token.length() < 6) return;

        DatagramSocket socket = null;
        try {
            String tokenPrefix = token.length() > 10 ? token.substring(0, 10) : token;
            String tokenHashHex = sha256Hex(token);
            if (tokenHashHex.isEmpty()) return;
            byte[] nonceBytes = new byte[8];
            random.nextBytes(nonceBytes);
            String nonce = toHex(nonceBytes);

            socket = new DatagramSocket();
            socket.setBroadcast(true);
            socket.setSoTimeout(1200);
            byte[] probe = ("PULT_SERVER_DISCOVER " + tokenPrefix + " " + nonce).getBytes(StandardCharsets.UTF_8);
            InetAddress bcast = InetAddress.getByName("255.255.255.255");
            socket.send(new DatagramPacket(probe, probe.length, bcast, SERVER_DISCOVERY_UDP_PORT));

            byte[] buf = new byte[2048];
            DatagramPacket pkt = new DatagramPacket(buf, buf.length);
            socket.receive(pkt);
            String json = new String(pkt.getData(), pkt.getOffset(), pkt.getLength(), StandardCharsets.UTF_8);
            if (!"pult-server-v1".equals(jsonString(json, "proto"))) return;
            if (!nonce.equals(jsonString(json, "nonce"))) return;
            String urlsJoined = jsonString(json, "urlsJoined");
            String proof = jsonString(json, "proof");
            if (urlsJoined.isEmpty() || proof.isEmpty()) return;
            String expected = hmacSha256Hex(tokenHashHex, "pult-srv:" + nonce + ":" + urlsJoined);
            if (!constantTimeEquals(expected, proof.trim().toLowerCase(Locale.US))) return;

            String[] found = urlsJoined.split(",");
            mergePeers(found);
            synchronized (this) {
                for (int i = 0; i < found.length; i++) {
                    String norm = normalizeBaseUrl(found[i]);
                    if (norm != null) {
                        this.baseUrl = norm;
                        break;
                    }
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (socket != null) {
                try {
                    socket.close();
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return toHex(md.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String hmacSha256Hex(String key, String data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        return toHex(mac.doFinal(data.getBytes(StandardCharsets.UTF_8)));
    }

    private static String toHex(byte[] bytes) {
        char[] hex = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = hex[v >>> 4];
            out[i * 2 + 1] = hex[v & 0x0F];
        }
        return new String(out);
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null) return false;
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    private static String normalizeBaseUrl(String raw) {
        if (raw == null) return null;
        String clean = raw.trim();
        while (clean.endsWith("/")) clean = clean.substring(0, clean.length() - 1);
        if (!clean.startsWith("http://") && !clean.startsWith("https://")) return null;
        return clean;
    }

    public void onNetworkAvailable() {
        networkAvailable = true;
        synchronized (netLock) {
            networkWoken = true;
            netLock.notifyAll();
        }
    }

    public void onNetworkLost() {
        networkAvailable = false;
    }

    public PultClient(String baseUrl, String deviceToken, boolean userConsent, PultActions actions) {
        if (baseUrl == null || baseUrl.trim().isEmpty()) throw new IllegalArgumentException("baseUrl");
        if (deviceToken == null || deviceToken.trim().isEmpty()) throw new IllegalArgumentException("deviceToken");
        if (actions == null) throw new IllegalArgumentException("actions");
        String[] parts = baseUrl.split("[\\s,;]+");
        for (int i = 0; i < parts.length; i++) {
            String norm = normalizeBaseUrl(parts[i]);
            if (norm != null && !peerUrls.contains(norm) && peerUrls.size() < 12) {
                peerUrls.add(norm);
            }
        }
        if (peerUrls.isEmpty()) {
            String fallback = baseUrl.trim();
            while (fallback.endsWith("/")) fallback = fallback.substring(0, fallback.length() - 1);
            peerUrls.add(fallback);
        }
        this.baseUrl = peerUrls.get(0);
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
        registerAndroidNetworkActiveListener();
        worker = new Thread(this::loop, "pult-client");
        worker.setDaemon(true);
        worker.start();
    }

    public synchronized void stop() {
        running = false;
        synchronized (netLock) {
            netLock.notifyAll();
        }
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
        long lastCommandMs = 0L;
        long backoffMs = 0L;
        while (running) {
            try {
                if (!networkAvailable || !isAndroidNetworkAvailable()) {
                    synchronized (netLock) {
                        networkWoken = false;
                        if (running && (!networkAvailable || !isAndroidNetworkAvailable())) {
                            netLock.wait(OFFLINE_SLEEP_MS);
                        }
                        if (networkWoken) {
                            networkWoken = false;
                            backoffMs = 0L;
                        }
                    }
                    continue;
                }
                long now = System.currentTimeMillis();
                boolean active = isAndroidInteractive() || (now - lastCommandMs < ACTIVE_COMMAND_WINDOW_MS);
                long beatInterval = active ? HEARTBEAT_ACTIVE_MS : HEARTBEAT_IDLE_MS;
                if (now - lastBeat >= beatInterval) {
                    heartbeat();
                    lastBeat = now;
                    backoffMs = 0L;
                }
                String commandJson = nextCommand(active ? POLL_WAIT_ACTIVE_SEC : POLL_WAIT_IDLE_SEC);
                backoffMs = 0L;
                if (commandJson == null) {
                    if (!active && running) {
                        synchronized (netLock) {
                            networkWoken = false;
                            if (running) {
                                netLock.wait(IDLE_POLL_PAUSE_MS);
                            }
                            if (networkWoken) {
                                networkWoken = false;
                            }
                        }
                    }
                    continue;
                }
                lastCommandMs = System.currentTimeMillis();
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
                    synchronized (netLock) {
                        networkWoken = false;
                        if (running) {
                            netLock.wait(sleepMs);
                        }
                        if (networkWoken) {
                            networkWoken = false;
                            backoffMs = 0L;
                        }
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    public void heartbeat() throws Exception {
        String model = androidModel();
        String activeApp = null;
        ActiveAppProvider aap = this.activeAppProvider;
        if (aap != null) {
            try {
                activeApp = aap.activeApp();
            } catch (Throwable ignored) {
            }
        }
        if (activeApp == null || activeApp.trim().isEmpty()) {
            activeApp = androidPackageName();
        }
        StringBuilder body = new StringBuilder(640);
        body.append('{');
        body.append("\"model\":\"").append(escape(model)).append("\",");
        body.append("\"os\":{\"name\":\"Android\",\"version\":\"").append(escape(androidRelease())).append("\"},");

        String batteryJson = androidBatteryJson();
        if (batteryJson != null) body.append("\"battery\":").append(batteryJson).append(',');

        String screenJson = androidScreenJson();
        if (screenJson != null) body.append("\"screen\":").append(screenJson).append(',');

        String ramJson = androidRamJson();
        if (ramJson != null) body.append("\"ram\":").append(ramJson).append(',');

        String storageJson = androidStorageJson();
        if (storageJson != null) body.append("\"storage\":").append(storageJson).append(',');

        String networkJson = androidNetworkJson();
        if (networkJson != null) body.append("\"network\":").append(networkJson).append(',');

        body.append("\"capabilities\":[");
        Set<String> caps = new LinkedHashSet<String>();
        caps.add("sdk");
        caps.add("android");
        CapabilityProvider cp = this.capabilityProvider;
        if (cp != null) {
            try {
                String[] extra = cp.capabilities();
                if (extra != null) {
                    for (int i = 0; i < extra.length; i++) {
                        if (extra[i] != null && !extra[i].isEmpty()) caps.add(extra[i]);
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        int idx = 0;
        for (String cap : caps) {
            if (idx++ > 0) body.append(',');
            body.append('"').append(escape(cap)).append('"');
        }
        body.append("],");
        body.append("\"agentVersion\":\"").append(escape(effectiveAgentVersion())).append("\",");
        body.append("\"hostPackage\":\"").append(escape(androidPackageName())).append("\",");
        P2pEndpointProvider ep = this.p2pEndpointProvider;
        if (ep != null) {
            try {
                String p2pUrl = ep.p2pEndpoint();
                if (p2pUrl != null && !p2pUrl.trim().isEmpty()) {
                    body.append("\"p2pEndpoint\":\"").append(escape(p2pUrl.trim())).append("\",");
                }
            } catch (Throwable ignored) {
            }
        }
        body.append("\"activeApp\":\"").append(escape(activeApp)).append("\"");
        body.append('}');

        Response response = request("POST", "/api/device/heartbeat", body.toString(), 20000);
        if (response.status == 401 || response.status == 403) {
            throw new AuthRevokedException("heartbeat HTTP " + response.status);
        }
        if (response.status >= 400) throw new IllegalStateException("heartbeat HTTP " + response.status);
        parseAndMergePeers(response.body);
        parseAndDispatchUpdate(response.body);
    }

    private void parseAndDispatchUpdate(String responseBody) {
        final UpdateHandler handler = this.updateHandler;
        if (handler == null || responseBody == null) return;
        try {
            String obj = jsonObject(responseBody, "update");
            if (obj == null || !obj.startsWith("{")) return;
            final String sdkBuild = jsonString(obj, "sdkBuild").trim();
            final String downloadPath = jsonString(obj, "downloadPath").trim();
            if (sdkBuild.isEmpty() || downloadPath.isEmpty()) return;
            if (sdkBuild.equals(effectiveAgentVersion())) return;
            final String jobId = jsonString(obj, "jobId").trim();
            final String sha256 = jsonString(obj, "sha256").trim().toLowerCase(Locale.US);
            final long sizeBytes = Math.max(0L, jsonLong(obj, "sizeBytes", 0L));
            Thread t = new Thread(new Runnable() {
                public void run() {
                    try {
                        handler.onUpdateAvailable(jobId, sdkBuild, downloadPath, sha256, sizeBytes);
                    } catch (Throwable ignored) {
                    }
                }
            }, "pult-auto-update");
            t.setDaemon(true);
            t.start();
        } catch (Throwable ignored) {
        }
    }

    public java.io.File downloadToFile(
            String pathOrUrl,
            java.io.File dest,
            long maxBytes,
            String expectedSha256) throws Exception {
        if (pathOrUrl == null || pathOrUrl.trim().isEmpty()) {
            throw new IllegalArgumentException("empty download path");
        }
        String trimmed = pathOrUrl.trim();
        boolean isRelative = trimmed.startsWith("/");
        String fullUrl = isRelative ? (currentBaseUrl() + trimmed) : trimmed;
        String lower = fullUrl.toLowerCase(Locale.US);
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            throw new IllegalArgumentException("only http:// or https:// urls are allowed");
        }
        boolean sendAuth = isRelative;
        if (!sendAuth) {
            String curBase = currentBaseUrl();
            if (curBase != null && fullUrl.startsWith(curBase + "/")) {
                sendAuth = true;
            }
        }
        HttpURLConnection conn = null;
        java.io.FileOutputStream fos = null;
        InputStream in = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(90000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "pult-sdk/" + VERSION);
            if (sendAuth) {
                conn.setRequestProperty("Authorization", "Bearer " + token);
            }
            int status = conn.getResponseCode();
            if (status == 401 || status == 403) {
                throw new AuthRevokedException("download HTTP " + status);
            }
            if (status >= 400) {
                throw new IllegalStateException("download HTTP " + status);
            }
            long contentLen = conn.getContentLengthLong();
            if (contentLen > maxBytes) {
                throw new IllegalStateException("file exceeds size limit (" + contentLen + ")");
            }
            java.io.File parent = dest.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            MessageDigest md = (expectedSha256 != null && !expectedSha256.trim().isEmpty())
                    ? MessageDigest.getInstance("SHA-256")
                    : null;
            in = conn.getInputStream();
            fos = new java.io.FileOutputStream(dest);
            byte[] buf = new byte[65536];
            long total = 0L;
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n == 0) continue;
                total += n;
                if (total > maxBytes) {
                    throw new IllegalStateException("file exceeds size limit");
                }
                fos.write(buf, 0, n);
                if (md != null) md.update(buf, 0, n);
            }
            fos.flush();
            fos.close();
            fos = null;
            if (total < 4L) {
                throw new IllegalStateException("downloaded file is empty");
            }
            if (md != null) {
                String actual = toHex(md.digest()).toLowerCase(Locale.US);
                String expected = expectedSha256.trim().toLowerCase(Locale.US);
                if (!constantTimeEquals(actual, expected)) {
                    throw new IllegalStateException("SHA-256 mismatch: expected " + expected + ", got " + actual);
                }
            }
            return dest;
        } catch (Exception ex) {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Throwable ignored) {
                }
                fos = null;
            }
            try {
                if (dest.exists()) dest.delete();
            } catch (Throwable ignored) {
            }
            throw ex;
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Throwable ignored) {
                }
            }
            if (in != null) {
                try {
                    in.close();
                } catch (Throwable ignored) {
                }
            }
            if (conn != null) conn.disconnect();
        }
    }

    static long jsonLong(String json, String key, long fallback) {
        if (json == null || key == null) return fallback;
        String needle = "\"" + key + "\"";
        int at = json.indexOf(needle);
        if (at < 0) return fallback;
        int colon = json.indexOf(':', at + needle.length());
        if (colon < 0) return fallback;
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        int start = i;
        if (i < json.length() && json.charAt(i) == '-') i++;
        while (i < json.length() && Character.isDigit(json.charAt(i))) i++;
        if (i == start || (i == start + 1 && json.charAt(start) == '-')) return fallback;
        try {
            return Long.parseLong(json.substring(start, i));
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    private void parseAndMergePeers(String responseBody) {
        try {
            String arr = jsonObject(responseBody, "peers");
            if (arr == null || !arr.startsWith("[")) return;
            java.util.List<String> found = new java.util.ArrayList<String>();
            int pos = 0;
            while (pos < arr.length()) {
                int q1 = arr.indexOf('"', pos);
                if (q1 < 0) break;
                int q2 = arr.indexOf('"', q1 + 1);
                if (q2 < 0) break;
                String candidate = arr.substring(q1 + 1, q2).trim();
                if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
                    found.add(candidate);
                }
                pos = q2 + 1;
            }
            if (!found.isEmpty()) {
                mergePeers(found.toArray(new String[found.size()]));
            }
        } catch (Throwable ignored) {
        }
    }

    public boolean uploadLiveFrame(byte[] jpegBytes, int width, int height) {
        if (jpegBytes == null || jpegBytes.length == 0 || jpegBytes.length > 2 * 1024 * 1024) {
            return false;
        }
        HttpURLConnection connection = null;
        try {
            String qs = "?w=" + Math.max(0, width) + "&h=" + Math.max(0, height);
            URL url = new URL(currentBaseUrl() + "/api/device/frame" + qs);
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(6000);
            connection.setReadTimeout(8000);
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(jpegBytes.length);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Content-Type", "image/jpeg");
            connection.setRequestProperty("User-Agent", "pult-sdk/" + VERSION);
            OutputStream out = connection.getOutputStream();
            out.write(jpegBytes);
            out.close();
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) {
                running = false;
                return false;
            }
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String text = readAll(stream);
            if (status >= 400) return false;
            return text.contains("\"watching\":true");
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public String uploadFile(String name, String mime, byte[] bytes) throws Exception {
        if (bytes == null || bytes.length == 0) throw new IllegalArgumentException("empty file");
        if (bytes.length > MAX_UPLOAD_BYTES) throw new IllegalArgumentException("file too large (>8 MB)");
        String safeName = (name == null || name.isEmpty()) ? "file.bin" : name;
        String safeMime = (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime;
        String body = "{"
                + "\"name\":\"" + escape(safeName) + "\","
                + "\"mime\":\"" + escape(safeMime) + "\","
                + "\"contentBase64\":\"" + base64Encode(bytes) + "\""
                + "}";
        Response response = request("POST", "/api/device/files", body, 45000);
        if (response.status == 401 || response.status == 403) {
            throw new AuthRevokedException("upload HTTP " + response.status);
        }
        if (response.status >= 400) {
            throw new IllegalStateException("upload HTTP " + response.status + ": " + clip(response.body));
        }
        String fileObj = jsonObject(response.body, "file");
        String id = fileObj != null ? jsonString(fileObj, "id") : jsonString(response.body, "id");
        if (id == null || id.isEmpty()) throw new IllegalStateException("upload response missing file id");
        return id;
    }

    public byte[] downloadFile(String fileId) throws Exception {
        if (fileId == null || fileId.trim().isEmpty()) throw new IllegalArgumentException("fileId");
        HttpURLConnection connection = null;
        try {
            URL url = new URL(baseUrl + "/api/device/files/" + fileId.trim());
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(20000);
            connection.setReadTimeout(45000);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("User-Agent", "pult-sdk/" + VERSION);
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) {
                throw new AuthRevokedException("download HTTP " + status);
            }
            if (status >= 400) {
                throw new IllegalStateException("download HTTP " + status);
            }
            String contentType = connection.getContentType();
            boolean maybeJson = contentType != null && contentType.toLowerCase().contains("application/json");
            InputStream in = connection.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            boolean checkedHeader = false;
            while ((n = in.read(buf)) >= 0) {
                if (!checkedHeader && n > 0) {
                    for (int i = 0; i < n; i++) {
                        byte b = buf[i];
                        if (b == ' ' || b == '\t' || b == '\r' || b == '\n') continue;
                        if (b == '{') maybeJson = true;
                        checkedHeader = true;
                        break;
                    }
                }
                total += n;
                int limit = maybeJson ? MAX_JSON_DOWNLOAD_BYTES : MAX_DOWNLOAD_BYTES;
                if (total > limit) {
                    throw new IllegalStateException("downloaded file exceeds size limit");
                }
                out.write(buf, 0, n);
            }
            byte[] raw = out.toByteArray();
            if (maybeJson) {
                String json = new String(raw, StandardCharsets.UTF_8);
                String trimmed = json.trim();
                if (trimmed.startsWith("{")) {
                    String b64 = jsonString(trimmed, "contentBase64");
                    if (b64.isEmpty()) {
                        throw new IllegalStateException("download response missing contentBase64");
                    }
                    byte[] decoded = base64Decode(b64);
                    if (decoded.length > MAX_DOWNLOAD_BYTES) {
                        throw new IllegalStateException("downloaded file exceeds 10 MB limit");
                    }
                    return decoded;
                }
            }
            if (raw.length > MAX_DOWNLOAD_BYTES) {
                throw new IllegalStateException("downloaded file exceeds 10 MB limit");
            }
            return raw;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String nextCommand(int waitSec) throws Exception {
        int clampedWait = Math.max(0, Math.min(25, waitSec));
        int readTimeoutMs = (clampedWait + 15) * 1000;
        Response response = request("GET", "/api/device/commands/next?wait=" + clampedWait, null, readTimeoutMs);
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
        for (int attempt = 0; attempt < 2; attempt++) {
            HttpURLConnection connection = null;
            try {
                URL url = new URL(currentBaseUrl() + path);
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
                if (status >= 500 && attempt < 1) {
                    Thread.sleep(400L * (1L << attempt));
                    continue;
                }
                return new Response(status, text);
            } catch (InterruptedException interrupted) {
                throw interrupted;
            } catch (Exception error) {
                last = error;
                rotatePeer();
                if (attempt == 1) {
                    discoverLanServerPeers();
                }
                if (attempt < 1) {
                    Thread.sleep(400L * (1L << attempt));
                }
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw last == null ? new IllegalStateException("network") : last;
    }

    private static volatile Object fallbackAndroidContext;

    public static void setFallbackAndroidContext(Object context) {
        if (context != null) {
            fallbackAndroidContext = context;
        }
    }

    private static Object currentAndroidApp() {
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object app = at.getMethod("currentApplication").invoke(null);
            if (app != null) return app;
        } catch (Throwable ignored) {
        }
        return fallbackAndroidContext;
    }

    private static String androidModel() {
        try {
            Class<?> build = Class.forName("android.os.Build");
            Object mfgObj = build.getField("MANUFACTURER").get(null);
            Object modelObj = build.getField("MODEL").get(null);
            String mfg = mfgObj == null ? "" : String.valueOf(mfgObj).trim();
            String model = modelObj == null ? "" : String.valueOf(modelObj).trim();
            if (model.isEmpty()) return mfg.isEmpty() ? "Pult SDK" : mfg;
            if (!mfg.isEmpty() && !model.toLowerCase().startsWith(mfg.toLowerCase())) {
                return mfg + " " + model;
            }
            return model;
        } catch (Throwable ignored) {
            return "Pult SDK";
        }
    }

    private static String androidPackageName() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return "sdk";
            Object pkg = app.getClass().getMethod("getPackageName").invoke(app);
            return pkg == null ? "sdk" : String.valueOf(pkg);
        } catch (Throwable ignored) {
            return "sdk";
        }
    }

    private void registerAndroidNetworkActiveListener() {
        if (activeListenerRegistered) return;
        try {
            Object app = currentAndroidApp();
            if (app == null) return;
            Object cm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "connectivity");
            if (cm == null) return;
            Class<?> listenerClass = Class.forName("android.net.ConnectivityManager$OnNetworkActiveListener");
            Object proxy = Proxy.newProxyInstance(
                    listenerClass.getClassLoader(),
                    new Class<?>[]{listenerClass},
                    new InvocationHandler() {
                        public Object invoke(Object proxyObj, Method method, Object[] args) {
                            if (method != null && "onNetworkActive".equals(method.getName())) {
                                onNetworkAvailable();
                            }
                            return null;
                        }
                    });
            cm.getClass().getMethod("addDefaultNetworkActiveListener", listenerClass).invoke(cm, proxy);
            activeListenerRegistered = true;
        } catch (Throwable ignored) {
        }
    }

    static boolean isAndroidInteractive() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return true;
            Object pm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "power");
            if (pm == null) return true;
            try {
                Object res = pm.getClass().getMethod("isInteractive").invoke(pm);
                if (res instanceof Boolean) return ((Boolean) res).booleanValue();
            } catch (NoSuchMethodException legacy) {
                Object res = pm.getClass().getMethod("isScreenOn").invoke(pm);
                if (res instanceof Boolean) return ((Boolean) res).booleanValue();
            }
        } catch (Throwable ignored) {
        }
        return true;
    }

    private static boolean isAndroidNetworkAvailable() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return true;
            Object cm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "connectivity");
            if (cm == null) return true;
            try {
                Method getActiveNet = cm.getClass().getMethod("getActiveNetwork");
                Object active = getActiveNet.invoke(cm);
                if (active == null) return false;
                Class<?> netClass = Class.forName("android.net.Network");
                Object caps = cm.getClass().getMethod("getNetworkCapabilities", netClass).invoke(cm, active);
                if (caps == null) return false;
                Method hasCap = caps.getClass().getMethod("hasCapability", int.class);
                return Boolean.TRUE.equals(hasCap.invoke(caps, Integer.valueOf(12)));
            } catch (NoSuchMethodException legacy) {
                Object ni = cm.getClass().getMethod("getActiveNetworkInfo").invoke(cm);
                if (ni == null) return false;
                Object connected = ni.getClass().getMethod("isConnected").invoke(ni);
                return Boolean.TRUE.equals(connected);
            }
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static String androidBatteryJson() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return null;
            Class<?> filterClass = Class.forName("android.content.IntentFilter");
            Object filter = filterClass.getConstructor(String.class)
                    .newInstance("android.intent.action.BATTERY_CHANGED");
            Class<?> receiverClass = Class.forName("android.content.BroadcastReceiver");
            Method reg = app.getClass().getMethod("registerReceiver", receiverClass, filterClass);
            Object intent = reg.invoke(app, null, filter);
            if (intent == null) return null;
            Method getIntExtra = intent.getClass().getMethod("getIntExtra", String.class, int.class);
            int level = ((Integer) getIntExtra.invoke(intent, "level", Integer.valueOf(-1))).intValue();
            int scale = ((Integer) getIntExtra.invoke(intent, "scale", Integer.valueOf(100))).intValue();
            int status = ((Integer) getIntExtra.invoke(intent, "status", Integer.valueOf(-1))).intValue();
            int tempTenths = ((Integer) getIntExtra.invoke(intent, "temperature", Integer.valueOf(Integer.MIN_VALUE))).intValue();
            if (level < 0 || scale <= 0) return null;
            int pct = Math.max(0, Math.min(100, (level * 100) / scale));
            boolean charging = (status == 2 || status == 5);
            StringBuilder sb = new StringBuilder();
            sb.append("{\"percent\":").append(pct).append(",\"charging\":").append(charging);
            if (tempTenths != Integer.MIN_VALUE && tempTenths >= -400 && tempTenths <= 1200) {
                int abs = Math.abs(tempTenths);
                sb.append(",\"tempC\":");
                if (tempTenths < 0) sb.append('-');
                sb.append(abs / 10).append('.').append(abs % 10);
            }
            sb.append('}');
            return sb.toString();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String androidScreenJson() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return null;
            Object wm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "window");
            if (wm == null) return null;
            try {
                Object metrics = wm.getClass().getMethod("getMaximumWindowMetrics").invoke(wm);
                if (metrics != null) {
                    Object bounds = metrics.getClass().getMethod("getBounds").invoke(metrics);
                    if (bounds != null) {
                        int w = ((Integer) bounds.getClass().getMethod("width").invoke(bounds)).intValue();
                        int h = ((Integer) bounds.getClass().getMethod("height").invoke(bounds)).intValue();
                        if (w > 0 && h > 0) {
                            return "{\"width\":" + w + ",\"height\":" + h + "}";
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
            Object display = wm.getClass().getMethod("getDefaultDisplay").invoke(wm);
            if (display == null) return null;
            Class<?> dmClass = Class.forName("android.util.DisplayMetrics");
            Object dm = dmClass.getConstructor().newInstance();
            try {
                display.getClass().getMethod("getRealMetrics", dmClass).invoke(display, dm);
            } catch (Throwable ignored) {
                display.getClass().getMethod("getMetrics", dmClass).invoke(display, dm);
            }
            int w = dmClass.getField("widthPixels").getInt(dm);
            int h = dmClass.getField("heightPixels").getInt(dm);
            if (w <= 0 || h <= 0) return null;
            return "{\"width\":" + w + ",\"height\":" + h + "}";
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String androidRamJson() {
        try {
            Object app = currentAndroidApp();
            if (app == null) return null;
            Object am = app.getClass().getMethod("getSystemService", String.class).invoke(app, "activity");
            if (am == null) return null;
            Class<?> memInfoClass = Class.forName("android.app.ActivityManager$MemoryInfo");
            Object memInfo = memInfoClass.getConstructor().newInstance();
            am.getClass().getMethod("getMemoryInfo", memInfoClass).invoke(am, memInfo);
            long avail = memInfoClass.getField("availMem").getLong(memInfo);
            long total = memInfoClass.getField("totalMem").getLong(memInfo);
            if (total <= 0L) return null;
            long freeMb = avail / (1024L * 1024L);
            long totalMb = total / (1024L * 1024L);
            return "{\"freeMb\":" + freeMb + ",\"totalMb\":" + totalMb + "}";
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String androidStorageJson() {
        try {
            Class<?> envClass = Class.forName("android.os.Environment");
            Object dataDir = envClass.getMethod("getDataDirectory").invoke(null);
            if (dataDir == null) return null;
            String path = String.valueOf(dataDir.getClass().getMethod("getPath").invoke(dataDir));
            Class<?> statFsClass = Class.forName("android.os.StatFs");
            Object statFs = statFsClass.getConstructor(String.class).newInstance(path);
            long avail = ((Long) statFsClass.getMethod("getAvailableBytes").invoke(statFs)).longValue();
            long total = ((Long) statFsClass.getMethod("getTotalBytes").invoke(statFs)).longValue();
            if (total <= 0L) return null;
            long freeMb = avail / (1024L * 1024L);
            long totalMb = total / (1024L * 1024L);
            return "{\"freeMb\":" + freeMb + ",\"totalMb\":" + totalMb + "}";
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String androidNetworkJson() {
        String type = null;
        try {
            Object app = currentAndroidApp();
            if (app != null) {
                Object cm = app.getClass().getMethod("getSystemService", String.class).invoke(app, "connectivity");
                if (cm != null) {
                    Object active = cm.getClass().getMethod("getActiveNetwork").invoke(cm);
                    if (active != null) {
                        Class<?> netClass = Class.forName("android.net.Network");
                        Object caps = cm.getClass().getMethod("getNetworkCapabilities", netClass).invoke(cm, active);
                        if (caps != null) {
                            Method hasTransport = caps.getClass().getMethod("hasTransport", int.class);
                            if (Boolean.TRUE.equals(hasTransport.invoke(caps, Integer.valueOf(1)))) type = "Wi-Fi";
                            else if (Boolean.TRUE.equals(hasTransport.invoke(caps, Integer.valueOf(0)))) type = "Mobile";
                            else if (Boolean.TRUE.equals(hasTransport.invoke(caps, Integer.valueOf(3)))) type = "Ethernet";
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        String ip = localIpv4();
        if (type == null && ip == null) return null;
        StringBuilder sb = new StringBuilder();
        sb.append('{');
        boolean needComma = false;
        if (type != null) {
            sb.append("\"type\":\"").append(escape(type)).append('"');
            needComma = true;
        }
        if (ip != null) {
            if (needComma) sb.append(',');
            sb.append("\"ip\":\"").append(escape(ip)).append('"');
        }
        sb.append('}');
        return sb.toString();
    }

    private static String localIpv4() {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface nif = ifaces.nextElement();
                if (!nif.isUp() || nif.isLoopback()) continue;
                Enumeration<InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (!addr.isLoopbackAddress() && addr instanceof Inet4Address) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static String base64Encode(byte[] data) {
        if (data == null || data.length == 0) return "";
        StringBuilder out = new StringBuilder(((data.length + 2) / 3) * 4);
        int i = 0;
        while (i < data.length) {
            int b0 = data[i++] & 0xff;
            int b1 = i < data.length ? data[i++] & 0xff : -1;
            int b2 = i < data.length ? data[i++] & 0xff : -1;
            out.append(B64_CHARS[b0 >> 2]);
            out.append(B64_CHARS[((b0 & 0x03) << 4) | (b1 < 0 ? 0 : (b1 >> 4))]);
            out.append(b1 < 0 ? '=' : B64_CHARS[((b1 & 0x0f) << 2) | (b2 < 0 ? 0 : (b2 >> 6))]);
            out.append(b2 < 0 ? '=' : B64_CHARS[b2 & 0x3f]);
        }
        return out.toString();
    }

    static byte[] base64Decode(String input) {
        if (input == null || input.isEmpty()) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream((input.length() * 3) / 4);
        int val = 0;
        int bits = -8;
        for (int i = 0; i < input.length(); i++) {
            char ch = input.charAt(i);
            if (ch == '=') break;
            int d;
            if (ch >= 'A' && ch <= 'Z') d = ch - 'A';
            else if (ch >= 'a' && ch <= 'z') d = ch - 'a' + 26;
            else if (ch >= '0' && ch <= '9') d = ch - '0' + 52;
            else if (ch == '+' || ch == '-') d = 62;
            else if (ch == '/' || ch == '_') d = 63;
            else continue;
            val = (val << 6) | d;
            bits += 6;
            if (bits >= 0) {
                out.write((val >> bits) & 0xff);
                bits -= 8;
            }
        }
        return out.toByteArray();
    }

    static int jsonInt(String json, String key, int fallback) {
        if (json == null || key == null) return fallback;
        String needle = "\"" + key + "\"";
        int at = json.indexOf(needle);
        if (at < 0) return fallback;
        int colon = json.indexOf(':', at + needle.length());
        if (colon < 0) return fallback;
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        int start = i;
        if (i < json.length() && json.charAt(i) == '-') i++;
        while (i < json.length() && Character.isDigit(json.charAt(i))) i++;
        if (i == start || (i == start + 1 && json.charAt(start) == '-')) return fallback;
        try {
            return Integer.parseInt(json.substring(start, i));
        } catch (NumberFormatException ignored) {
            return fallback;
        }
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
