package dev.pult.sdk;

import android.content.Context;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure-Java lightweight P2P HTTP + UDP discovery node inside the patched Android app.
 * Zero native .so libraries (~10 KB bytecode), works on every CPU architecture.
 *
 * Security:
 *   - GET /p2p/ping returns protocol info without exposing secrets.
 *   - POST /p2p/exec requires EITHER:
 *       1. X-Pult-P2P-Ts (within +/-120s) + X-Pult-P2P-Sig == HMAC-SHA256(sha256(token), ts + ":" + body)
 *       2. Authorization: Bearer <token> (constant-time compare)
 *   - UDP discovery responder emits only tokenPrefix (first 10 chars), never the token.
 */
final class PultP2PNode {
    static final int DEFAULT_HTTP_PORT = 17654;
    static final int DEFAULT_UDP_PORT = 17655;
    private static final int MAX_BODY_BYTES = 512 * 1024;
    private static final long MAX_CLOCK_SKEW_SEC = 120L;
    private static final String DISCOVER_PROBE = "PULT_P2P_DISCOVER";

    private static volatile boolean running;
    private static volatile int boundPort;
    private static volatile String deviceToken = "";
    private static volatile String tokenHashHex = "";
    private static volatile String tokenPrefix = "";
    private static volatile String appPkg = "";
    private static volatile PultActions handler;
    private static ServerSocket serverSocket;
    private static DatagramSocket udpSocket;

    static synchronized void start(Context ctx, String token, PultActions actions) {
        if (running || token == null || token.trim().isEmpty() || actions == null) return;
        deviceToken = token.trim();
        tokenHashHex = sha256Hex(deviceToken);
        tokenPrefix = deviceToken.length() > 10 ? deviceToken.substring(0, 10) : deviceToken;
        handler = actions;
        appPkg = resolvePkg(ctx);
        running = true;

        try {
            ServerSocket ss;
            try {
                ss = new ServerSocket(DEFAULT_HTTP_PORT);
            } catch (Throwable busy) {
                ss = new ServerSocket(0);
            }
            serverSocket = ss;
            boundPort = ss.getLocalPort();
            final ServerSocket activeServer = ss;
            Thread acceptThread = new Thread(new Runnable() {
                public void run() {
                    acceptLoop(activeServer);
                }
            }, "pult-p2p-http");
            acceptThread.setDaemon(true);
            acceptThread.start();
        } catch (Throwable ignored) {
            running = false;
            boundPort = 0;
            return;
        }

        try {
            final DatagramSocket ds = new DatagramSocket(DEFAULT_UDP_PORT);
            ds.setBroadcast(true);
            udpSocket = ds;
            Thread udpThread = new Thread(new Runnable() {
                public void run() {
                    udpLoop(ds);
                }
            }, "pult-p2p-udp");
            udpThread.setDaemon(true);
            udpThread.start();
        } catch (Throwable ignored) {
            // UDP discovery is optional; HTTP P2P node remains active.
        }
    }

    static boolean isRunning() {
        return running && boundPort > 0;
    }

    static String getEndpointUrl() {
        if (!isRunning()) return null;
        String ip = localIpv4();
        if (ip == null || ip.isEmpty()) return null;
        return "http://" + ip + ":" + boundPort;
    }

    static synchronized void stop() {
        running = false;
        boundPort = 0;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (Throwable ignored) {
            }
            serverSocket = null;
        }
        if (udpSocket != null) {
            try {
                udpSocket.close();
            } catch (Throwable ignored) {
            }
            udpSocket = null;
        }
    }

    private static void acceptLoop(ServerSocket ss) {
        while (running && !ss.isClosed()) {
            try {
                final Socket client = ss.accept();
                Thread t = new Thread(new Runnable() {
                    public void run() {
                        handleSocket(client);
                    }
                }, "pult-p2p-req");
                t.setDaemon(true);
                t.start();
            } catch (Throwable ignored) {
                if (!running || ss.isClosed()) break;
            }
        }
    }

    private static void udpLoop(DatagramSocket ds) {
        byte[] buf = new byte[512];
        while (running && !ds.isClosed()) {
            try {
                DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                ds.receive(pkt);
                String msg = new String(pkt.getData(), pkt.getOffset(), pkt.getLength(), StandardCharsets.UTF_8).trim();
                if (!DISCOVER_PROBE.equals(msg)) continue;
                String ep = getEndpointUrl();
                if (ep == null) continue;
                String replyJson = "{"
                        + "\"proto\":\"pult-p2p-v1\","
                        + "\"package\":\"" + PultClient.escape(appPkg) + "\","
                        + "\"model\":\"" + PultClient.escape(deviceModel()) + "\","
                        + "\"p2pUrl\":\"" + PultClient.escape(ep) + "\","
                        + "\"tokenPrefix\":\"" + PultClient.escape(tokenPrefix) + "\""
                        + "}";
                byte[] out = replyJson.getBytes(StandardCharsets.UTF_8);
                DatagramPacket resp = new DatagramPacket(out, out.length, pkt.getAddress(), pkt.getPort());
                ds.send(resp);
            } catch (Throwable ignored) {
                if (!running || ds.isClosed()) break;
            }
        }
    }

    private static void handleSocket(Socket socket) {
        try {
            socket.setSoTimeout(5000);
            InputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            String requestLine = readLineAscii(in, 4096);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                sendJson(out, 400, "Bad Request", "{\"ok\":false,\"error\":\"bad_request\"}");
                return;
            }
            String method = parts[0].trim().toUpperCase(Locale.US);
            String path = parts[1].trim();
            int qIdx = path.indexOf('?');
            if (qIdx >= 0) path = path.substring(0, qIdx);

            Map<String, String> headers = new HashMap<String, String>();
            int headerCount = 0;
            while (headerCount < 48) {
                String line = readLineAscii(in, 4096);
                if (line == null || line.isEmpty()) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
                }
                headerCount++;
            }

            if ("OPTIONS".equals(method)) {
                sendRaw(out, 204, "No Content", "text/plain", new byte[0]);
                return;
            }

            if ("GET".equals(method) && "/p2p/ping".equals(path)) {
                sendJson(out, 200, "OK",
                        "{\"ok\":true,\"proto\":\"pult-p2p-v1\",\"port\":" + boundPort + "}");
                return;
            }

            if ("POST".equals(method) && "/p2p/exec".equals(path)) {
                int contentLength = 0;
                String cl = headers.get("content-length");
                if (cl != null && !cl.isEmpty()) {
                    try {
                        contentLength = Integer.parseInt(cl);
                    } catch (NumberFormatException ignored) {
                        sendJson(out, 400, "Bad Request", "{\"ok\":false,\"error\":\"bad_length\"}");
                        return;
                    }
                }
                if (contentLength < 0 || contentLength > MAX_BODY_BYTES) {
                    sendJson(out, 413, "Payload Too Large", "{\"ok\":false,\"error\":\"too_large\"}");
                    return;
                }
                byte[] bodyBytes = readExact(in, contentLength);
                String bodyStr = new String(bodyBytes, StandardCharsets.UTF_8);

                if (!isAuthorized(headers, bodyStr)) {
                    sendJson(out, 401, "Unauthorized", "{\"ok\":false,\"error\":\"unauthorized\"}");
                    return;
                }

                String type = PultClient.jsonString(bodyStr, "type");
                String payload = PultClient.jsonObject(bodyStr, "payload");
                if (type == null || type.isEmpty()) {
                    sendJson(out, 400, "Bad Request", "{\"ok\":false,\"error\":\"missing_type\"}");
                    return;
                }
                PultActions.PultResult result;
                try {
                    result = handler.execute(type, payload == null ? "{}" : payload);
                } catch (Throwable err) {
                    result = PultActions.PultResult.fail(String.valueOf(err));
                }
                String payloadJson = (result.payloadJson == null || result.payloadJson.trim().isEmpty())
                        ? "{}"
                        : result.payloadJson;
                String resp = "{"
                        + "\"ok\":" + (result.exitCode == 0 ? "true" : "false") + ","
                        + "\"exitCode\":" + result.exitCode + ","
                        + "\"stdout\":\"" + PultClient.escape(clip(result.stdout, 32000)) + "\","
                        + "\"stderr\":\"" + PultClient.escape(clip(result.stderr, 32000)) + "\","
                        + "\"payload\":" + payloadJson + ","
                        + "\"transport\":\"p2p_direct\""
                        + "}";
                sendJson(out, 200, "OK", resp);
                return;
            }

            sendJson(out, 404, "Not Found", "{\"ok\":false,\"error\":\"not_found\"}");
        } catch (Throwable ignored) {
        } finally {
            try {
                socket.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static boolean isAuthorized(Map<String, String> headers, String bodyStr) {
        // Mode 1: HMAC-SHA256(tokenHashHex, ts + ":" + body)
        String tsStr = headers.get("x-pult-p2p-ts");
        String sigHex = headers.get("x-pult-p2p-sig");
        if (tsStr != null && sigHex != null && !tokenHashHex.isEmpty()) {
            try {
                long ts = Long.parseLong(tsStr.trim());
                long nowSec = System.currentTimeMillis() / 1000L;
                if (Math.abs(nowSec - ts) <= MAX_CLOCK_SKEW_SEC) {
                    String expected = hmacSha256Hex(tokenHashHex, tsStr.trim() + ":" + bodyStr);
                    if (constantTimeEquals(expected, sigHex.trim().toLowerCase(Locale.US))) {
                        return true;
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        // Mode 2: Bearer token fallback
        String auth = headers.get("authorization");
        if (auth != null && auth.regionMatches(true, 0, "Bearer ", 0, 7) && !deviceToken.isEmpty()) {
            String supplied = auth.substring(7).trim();
            return constantTimeEquals(deviceToken, supplied);
        }
        return false;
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
        byte[] ab = a.getBytes(StandardCharsets.UTF_8);
        byte[] bb = b.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(ab, bb);
    }

    private static String readLineAscii(InputStream in, int maxLen) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') {
                bos.write(b);
                if (bos.size() > maxLen) throw new IllegalStateException("line too long");
            }
        }
        if (b == -1 && bos.size() == 0) return null;
        return new String(bos.toByteArray(), StandardCharsets.US_ASCII);
    }

    private static byte[] readExact(InputStream in, int len) throws Exception {
        if (len <= 0) return new byte[0];
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) break;
            off += n;
        }
        if (off < len) {
            byte[] shortBuf = new byte[off];
            System.arraycopy(buf, 0, shortBuf, 0, off);
            return shortBuf;
        }
        return buf;
    }

    private static void sendJson(OutputStream out, int code, String reason, String json) throws Exception {
        sendRaw(out, code, reason, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private static void sendRaw(OutputStream out, int code, String reason, String contentType, byte[] body) throws Exception {
        String headers = "HTTP/1.1 " + code + " " + reason + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Headers: Content-Type, Authorization, X-Pult-P2P-Ts, X-Pult-P2P-Sig\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.US_ASCII));
        if (body.length > 0) out.write(body);
        out.flush();
    }

    private static String localIpv4() {
        String fallback = null;
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs != null && addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && !addr.isLinkLocalAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip.startsWith("192.168.") || ip.startsWith("10.")) return ip;
                        if (fallback == null) fallback = ip;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return fallback;
    }

    private static String resolvePkg(Context ctx) {
        try {
            if (ctx != null) {
                String p = ctx.getPackageName();
                if (p != null) return p;
            }
        } catch (Throwable ignored) {
        }
        return "";
    }

    private static String deviceModel() {
        try {
            Class<?> build = Class.forName("android.os.Build");
            Object m = build.getField("MODEL").get(null);
            return m == null ? "Android" : String.valueOf(m);
        } catch (Throwable ignored) {
            return "Android";
        }
    }

    private static String clip(String s, int max) {
        if (s == null) return "";
        return s.length() <= max ? s : s.substring(0, max);
    }

    private PultP2PNode() {
    }
}
