package dev.pult.server;

import android.content.Context;
import android.content.SharedPreferences;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;

final class ServerPrefs {
    private static final String PREFS_NAME = "pult_server";
    private static final String KEY_PORT = "port";
    private static final String KEY_PASSWORD = "password";
    private static final String KEY_AUTOSTART = "autostart_boot";
    private static final String KEY_KEEP_AWAKE = "keep_cpu_awake";
    private static final String KEY_TUNNEL_ENABLED = "tunnel_enabled";
    private static final String KEY_TUNNEL_TOKEN = "tunnel_token";
    private static final String KEY_CUSTOM_PUBLIC_URL = "custom_public_url";
    private static final String ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
    static final int DEFAULT_PORT = 3000;

    private ServerPrefs() {
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static String generatePassword() {
        SecureRandom rng = new SecureRandom();
        StringBuilder sb = new StringBuilder("pult-");
        for (int i = 0; i < 10; i++) {
            sb.append(ALPHABET.charAt(rng.nextInt(ALPHABET.length())));
        }
        return sb.toString();
    }

    static int getPort(Context ctx) {
        int port = prefs(ctx).getInt(KEY_PORT, DEFAULT_PORT);
        if (port < 1024 || port > 65535) return DEFAULT_PORT;
        return port;
    }

    static void setPort(Context ctx, int port) {
        int safe = (port >= 1024 && port <= 65535) ? port : DEFAULT_PORT;
        prefs(ctx).edit().putInt(KEY_PORT, safe).apply();
    }

    static String getPassword(Context ctx) {
        SharedPreferences sp = prefs(ctx);
        String pass = sp.getString(KEY_PASSWORD, null);
        if (pass == null || pass.trim().isEmpty()) {
            String generated = generatePassword();
            sp.edit().putString(KEY_PASSWORD, generated).apply();
            return generated;
        }
        return pass.trim();
    }

    static void setPassword(Context ctx, String password) {
        if (password == null || password.trim().isEmpty()) return;
        prefs(ctx).edit().putString(KEY_PASSWORD, password.trim()).apply();
    }

    static boolean isAutoStartOnBoot(Context ctx) {
        return prefs(ctx).getBoolean(KEY_AUTOSTART, false);
    }

    static void setAutoStartOnBoot(Context ctx, boolean enabled) {
        prefs(ctx).edit().putBoolean(KEY_AUTOSTART, enabled).apply();
    }

    static boolean isKeepAwakeEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_KEEP_AWAKE, false);
    }

    static void setKeepAwakeEnabled(Context ctx, boolean enabled) {
        prefs(ctx).edit().putBoolean(KEY_KEEP_AWAKE, enabled).apply();
    }

    static boolean isTunnelEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_TUNNEL_ENABLED, true);
    }

    static void setTunnelEnabled(Context ctx, boolean enabled) {
        prefs(ctx).edit().putBoolean(KEY_TUNNEL_ENABLED, enabled).apply();
    }

    static String getTunnelToken(Context ctx) {
        String val = prefs(ctx).getString(KEY_TUNNEL_TOKEN, "");
        return val == null ? "" : val.trim();
    }

    static void setTunnelToken(Context ctx, String token) {
        String safe = token == null ? "" : token.trim();
        prefs(ctx).edit().putString(KEY_TUNNEL_TOKEN, safe).apply();
    }

    static String getCustomPublicUrl(Context ctx) {
        String val = prefs(ctx).getString(KEY_CUSTOM_PUBLIC_URL, "");
        return normalizePublicUrl(val);
    }

    static void setCustomPublicUrl(Context ctx, String url) {
        prefs(ctx).edit().putString(KEY_CUSTOM_PUBLIC_URL, normalizePublicUrl(url)).apply();
    }

    private static String normalizePublicUrl(String raw) {
        if (raw == null) return "";
        String clean = raw.trim();
        while (clean.endsWith("/")) {
            clean = clean.substring(0, clean.length() - 1);
        }
        if (clean.startsWith("https://") || clean.startsWith("http://")) {
            return clean;
        }
        return "";
    }

    static List<String> getLanIps() {
        List<String> preferred = new ArrayList<String>();
        List<String> others = new ArrayList<String>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            if (ifaces != null) {
                for (NetworkInterface nif : Collections.list(ifaces)) {
                    if (nif == null || nif.isLoopback() || !nif.isUp()) continue;
                    String name = nif.getName() == null ? "" : nif.getName().toLowerCase();
                    Enumeration<InetAddress> addrs = nif.getInetAddresses();
                    for (InetAddress addr : Collections.list(addrs)) {
                        if (!(addr instanceof Inet4Address) || addr.isLoopbackAddress()) continue;
                        String ip = addr.getHostAddress();
                        if (ip == null || ip.isEmpty()) continue;
                        if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("ap")) {
                            if (!preferred.contains(ip)) preferred.add(ip);
                        } else {
                            if (!others.contains(ip)) others.add(ip);
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        List<String> result = new ArrayList<String>(preferred);
        for (String ip : others) {
            if (!result.contains(ip)) result.add(ip);
        }
        if (result.isEmpty()) {
            result.add("127.0.0.1");
        }
        return result;
    }
}
