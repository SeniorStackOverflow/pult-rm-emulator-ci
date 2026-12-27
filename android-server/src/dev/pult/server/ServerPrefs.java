package dev.pult.server;

import android.content.Context;
import android.content.SharedPreferences;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;

final class ServerPrefs {
    private static final String PREFS_NAME = "pult_server";
    private static final String KEY_PORT = "port";
    private static final String KEY_PASSWORD = "password";
    private static final String KEY_AUTOSTART = "autostart_boot";
    static final int DEFAULT_PORT = 3000;
    static final String DEFAULT_PASSWORD = "pult-local-test-123";

    private ServerPrefs() {
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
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
            sp.edit().putString(KEY_PASSWORD, DEFAULT_PASSWORD).apply();
            return DEFAULT_PASSWORD;
        }
        return pass.trim();
    }

    static void setPassword(Context ctx, String password) {
        String safe = (password == null || password.trim().isEmpty()) ? DEFAULT_PASSWORD : password.trim();
        prefs(ctx).edit().putString(KEY_PASSWORD, safe).apply();
    }

    static boolean isAutoStartOnBoot(Context ctx) {
        return prefs(ctx).getBoolean(KEY_AUTOSTART, false);
    }

    static void setAutoStartOnBoot(Context ctx, boolean enabled) {
        prefs(ctx).edit().putBoolean(KEY_AUTOSTART, enabled).apply();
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
