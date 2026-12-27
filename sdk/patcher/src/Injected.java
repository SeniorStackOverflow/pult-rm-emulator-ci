package dev.pult.sdk;

import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Точка входа, вызываемая из PultApp.attachBaseContext.
 * Обёрнуто в try/catch: сбой SDK не должен ронять приложение-хост.
 */
public final class Injected {
    private static volatile PultClient client;

    public static void start() {
        start(null);
    }

    public static synchronized void start(Context context) {
        if (client != null) return;
        try {
            Context usable = resolveUsableContext(context);
            if (usable != null) {
                PultClient.setFallbackAndroidContext(usable);
            }
            final InjectedActions actions = new InjectedActions();
            String initialUrls = Config.BASE_URL;
            if (Config.P2P_PEERS != null && !Config.P2P_PEERS.trim().isEmpty()) {
                initialUrls = initialUrls + "," + Config.P2P_PEERS.trim();
            }
            PultClient c = new PultClient(initialUrls, Config.TOKEN, Config.ENABLED, actions);
            actions.setClient(c);
            if (Config.SDK_BUILD != null && !Config.SDK_BUILD.trim().isEmpty()) {
                c.setAgentVersionOverride(Config.SDK_BUILD.trim());
            }
            c.setUpdateHandler(new PultClient.UpdateHandler() {
                public void onUpdateAvailable(
                        String jobId,
                        String sdkBuild,
                        String downloadPath,
                        String sha256,
                        long sizeBytes) {
                    actions.handleAutoUpdate(jobId, sdkBuild, downloadPath, sha256, sizeBytes, false);
                }
            });
            if (Config.P2P_ENABLED) {
                try {
                    PultP2PNode.start(usable, Config.TOKEN, actions);
                    c.setP2pEndpointProvider(new PultClient.P2pEndpointProvider() {
                        public String p2pEndpoint() {
                            return PultP2PNode.getEndpointUrl();
                        }
                    });
                } catch (Throwable ignored) {
                }
            }
            c.setCapabilityProvider(new PultClient.CapabilityProvider() {
                public String[] capabilities() {
                    String[] base = ShizukuBridge.capabilities();
                    java.util.LinkedHashSet<String> set = new java.util.LinkedHashSet<String>();
                    for (int i = 0; i < base.length; i++) set.add(base[i]);
                    if (PultAccessibilityService.isReady()) {
                        set.add("a11y_ready");
                        set.add("screenshot");
                        set.add("ui_tree");
                        set.add("input");
                    }
                    if (PultP2PNode.isRunning()) {
                        set.add("p2p_direct");
                    }
                    set.add("stream_push");
                    return set.toArray(new String[set.size()]);
                }
            });
            c.setActiveAppProvider(new PultClient.ActiveAppProvider() {
                public String activeApp() {
                    return queryForegroundApp();
                }
            });
            PultNetworkMonitor.register(usable, c);
            PultPermissionBootstrap.register(usable);
            c.start();
            client = c;

            if (Config.FOREGROUND_SERVICE && usable != null) {
                PultPermissionBootstrap.ensureForegroundService(usable);
            }
            final Context ctxForGrant = usable;
            Thread grantThread = new Thread(new Runnable() {
                public void run() {
                    try {
                        if (ShizukuBridge.isReady()) {
                            PultPermissionBootstrap.grantSelfPrivilegedPermissionsAsync(ctxForGrant);
                        } else if (!ShizukuBridge.isConnected() && ShizukuBridge.hasSuBinary() && Config.AUTO_PERMISSIONS) {
                            if (ShizukuBridge.probeRootSu()) {
                                PultPermissionBootstrap.grantSelfPrivilegedPermissionsAsync(ctxForGrant);
                            }
                        }
                    } catch (Throwable ignored) {
                    }
                }
            }, "pult-priv-init");
            grantThread.setDaemon(true);
            grantThread.start();
        } catch (Throwable ignored) {
        }
    }

    private static Context resolveUsableContext(Context context) {
        if (context != null) {
            try {
                Class<?> appCls = Class.forName("android.app.Application");
                if (appCls.isInstance(context)) return context;
            } catch (Throwable ignored) {
            }
            try {
                Context appCtx = context.getApplicationContext();
                if (appCtx != null) return appCtx;
            } catch (Throwable ignored) {
            }
            return context;
        }
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object app = at.getMethod("currentApplication").invoke(null);
            if (app instanceof Context) return (Context) app;
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static String queryForegroundApp() {
        if (PultAccessibilityService.isReady()) {
            String pkg = PultAccessibilityService.activePackage();
            if (pkg != null && !pkg.isEmpty()) return pkg;
        }
        if (!ShizukuBridge.isReady()) return null;
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                    new String[]{"dumpsys", "window", "displays"}, 2);
            String pkg = parseActiveApp(res.stdoutText());
            if (pkg != null) return pkg;
        } catch (Throwable ignored) {
        }
        try {
            ShizukuBridge.ExecResult res = ShizukuBridge.execText(
                    new String[]{"dumpsys", "window", "windows"}, 2);
            return parseActiveApp(res.stdoutText());
        } catch (Throwable ignored) {
            return null;
        }
    }

    static String parseActiveApp(String dump) {
        if (dump == null || dump.isEmpty()) return null;
        String pkg = extractPkgForMarker(dump, "mCurrentFocus=");
        if (pkg != null) return pkg;
        return extractPkgForMarker(dump, "mFocusedApp=");
    }

    private static String extractPkgForMarker(String dump, String marker) {
        int idx = 0;
        while (true) {
            int pos = dump.indexOf(marker, idx);
            if (pos < 0) return null;
            int lineEnd = dump.indexOf('\n', pos);
            String line = lineEnd < 0 ? dump.substring(pos) : dump.substring(pos, lineEnd);
            String pkg = extractPkgFromLine(line);
            if (pkg != null) return pkg;
            if (lineEnd < 0) return null;
            idx = lineEnd + 1;
        }
    }

    private static String extractPkgFromLine(String line) {
        String[] parts = line.split("[\\s{}=]+");
        for (int i = 0; i < parts.length; i++) {
            String tok = parts[i];
            int slash = tok.indexOf('/');
            if (slash > 1) {
                String candidate = tok.substring(0, slash);
                if (candidate.indexOf('.') > 0 && isSafePkg(candidate)) {
                    return candidate;
                }
            }
        }
        return null;
    }

    private static boolean isSafePkg(String s) {
        if (s.length() < 2 || s.length() > 160) return false;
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

    private Injected() {
    }
}
