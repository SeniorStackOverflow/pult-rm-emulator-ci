package dev.pult.server;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class PultServerService extends Service {
    private static final String TAG = "PultServer";
    private static final String CHANNEL_ID = "pult_server_channel";
    private static final int NOTIFICATION_ID = 7101;
    private static final int FGS_TYPE_DATA_SYNC = 1;
    private static final int MAX_LOG_LINES = 150;
    private static final int MAX_RAPID_CRASHES = 5;

    static final String ACTION_START = "dev.pult.server.START";
    static final String ACTION_STOP = "dev.pult.server.STOP";
    static final String ACTION_RESTART = "dev.pult.server.RESTART";

    static final String STATE_STOPPED = "stopped";
    static final String STATE_EXTRACTING = "extracting";
    static final String STATE_STARTING = "starting";
    static final String STATE_RUNNING = "running";
    static final String STATE_ERROR = "error";

    static volatile String currentState = STATE_STOPPED;
    static volatile String lastError = "";
    static volatile int activePort = ServerPrefs.DEFAULT_PORT;
    static volatile List<String> activeUrls = Collections.emptyList();

    private static final List<String> logBuffer = new ArrayList<String>();

    private volatile boolean desiredRunning = false;
    private volatile Process nodeProcess = null;
    private volatile Thread workerThread = null;
    private volatile PowerManager.WakeLock wakeLock = null;
    private final Object lock = new Object();

    static void start(Context ctx) {
        Intent i = new Intent(ctx, PultServerService.class);
        i.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }

    static void stop(Context ctx) {
        Intent i = new Intent(ctx, PultServerService.class);
        i.setAction(ACTION_STOP);
        try {
            ctx.startService(i);
        } catch (Throwable ignored) {
        }
    }

    static void restart(Context ctx) {
        Intent i = new Intent(ctx, PultServerService.class);
        i.setAction(ACTION_RESTART);
        if (Build.VERSION.SDK_INT >= 26) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }

    static String getLogsText() {
        synchronized (logBuffer) {
            if (logBuffer.isEmpty()) return "Лог пуст. Ожидание запуска…";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < logBuffer.size(); i++) {
                if (i > 0) sb.append('\n');
                sb.append(logBuffer.get(i));
            }
            return sb.toString();
        }
    }

    static void appendLog(String line) {
        if (line == null) return;
        String clean = line.trim();
        if (clean.isEmpty()) return;
        Log.i(TAG, clean);
        synchronized (logBuffer) {
            logBuffer.add(clean);
            while (logBuffer.size() > MAX_LOG_LINES) {
                logBuffer.remove(0);
            }
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null && intent.getAction() != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            appendLog("* Остановка сервера по запросу…");
            desiredRunning = false;
            currentState = STATE_STOPPED;
            killNodeProcess();
            releaseWakeLock();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }

        activePort = ServerPrefs.getPort(this);
        activeUrls = buildUrls(activePort);
        ensureForeground("Запуск локального сервера…");
        acquireWakeLock();

        if (ACTION_RESTART.equals(action)) {
            appendLog("* Перезапуск сервера…");
            lastError = "";
            desiredRunning = true;
            killNodeProcess();
            ensureWorkerStarted();
            return START_STICKY;
        }

        lastError = "";
        desiredRunning = true;
        ensureWorkerStarted();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        desiredRunning = false;
        currentState = STATE_STOPPED;
        killNodeProcess();
        releaseWakeLock();
        super.onDestroy();
    }

    private void ensureWorkerStarted() {
        synchronized (lock) {
            Thread t = workerThread;
            if (t != null && t.isAlive()) {
                return;
            }
            Thread next = new Thread(new Runnable() {
                @Override
                public void run() {
                    runSupervisorLoop();
                }
            }, "pult-server-supervisor");
            next.setDaemon(true);
            workerThread = next;
            next.start();
        }
    }

    private void runSupervisorLoop() {
        int rapidCrashes = 0;
        while (desiredRunning) {
            long startedAt = System.currentTimeMillis();
            try {
                File filesDir = getFilesDir();
                File serverDir = new File(filesDir, "server");
                File dataDir = new File(filesDir, "data/pglite");
                if (!dataDir.exists()) dataDir.mkdirs();

                ensureBundleExtracted(serverDir);
                if (!desiredRunning) break;

                int port = ServerPrefs.getPort(this);
                String password = ServerPrefs.getPassword(this);
                activePort = port;
                activeUrls = buildUrls(port);
                currentState = STATE_STARTING;
                updateNotification("Запуск на порту " + port + "…");

                String nativeDir = getApplicationInfo().nativeLibraryDir;
                File nodeBin = new File(nativeDir, "libpultnode.so");
                File serverJs = new File(serverDir, "server.js");
                appendLog("* node=" + nodeBin.getAbsolutePath()
                        + " exists=" + nodeBin.exists()
                        + " canExec=" + nodeBin.canExecute()
                        + " size=" + nodeBin.length());
                if (!nodeBin.exists()) {
                    throw new IOException("Не найден libpultnode.so в " + nativeDir);
                }
                if (!serverJs.exists()) {
                    throw new IOException("Не найден server.js в " + serverDir.getAbsolutePath());
                }

                ProcessBuilder pb = new ProcessBuilder(
                        nodeBin.getAbsolutePath(),
                        serverJs.getAbsolutePath());
                pb.directory(serverDir);
                pb.redirectErrorStream(true);
                Map<String, String> env = pb.environment();
                env.put("LD_LIBRARY_PATH", nativeDir);
                env.put("TMPDIR", getCacheDir().getAbsolutePath());
                env.put("HOME", filesDir.getAbsolutePath());
                env.put("NODE_ENV", "production");
                env.put("HOSTNAME", "0.0.0.0");
                env.put("PORT", String.valueOf(port));
                env.put("PULT_DATA_DIR", dataDir.getAbsolutePath());
                env.put("PULT_LOCAL_PANEL_PASSWORD", password);
                env.put("PULT_PANEL_PASSWORD", password);
                env.put("NODE_OPTIONS", "--max-old-space-size=384");
                File certFile = new File(serverDir, "certs/cert.pem");
                if (certFile.exists()) {
                    env.put("SSL_CERT_FILE", certFile.getAbsolutePath());
                }

                appendLog("* Запуск Пульт Сервер на http://0.0.0.0:" + port);
                Process proc = pb.start();
                nodeProcess = proc;
                startHealthProbeThread(port, proc);

                BufferedReader reader = new BufferedReader(
                        new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8));
                String line;
                while ((line = reader.readLine()) != null) {
                    appendLog(line);
                    if (line.contains("Ready in") && STATE_RUNNING.equals(currentState) == false) {
                        markRunning(port);
                    }
                }
                int exitCode = proc.waitFor();
                if (nodeProcess == proc) nodeProcess = null;
                appendLog("* Процесс Node.js завершился с кодом " + exitCode);

                if (!desiredRunning) break;
                long uptime = System.currentTimeMillis() - startedAt;
                if (uptime > 30000L) {
                    rapidCrashes = 0;
                } else {
                    rapidCrashes++;
                }
                if (rapidCrashes >= MAX_RAPID_CRASHES) {
                    lastError = "Сервер упал " + rapidCrashes + " раз подряд (код " + exitCode + ")";
                    currentState = STATE_ERROR;
                    updateNotification("Ошибка запуска сервера");
                    desiredRunning = false;
                    break;
                }
                long waitMs = rapidCrashes <= 1 ? 2000L : (rapidCrashes == 2 ? 5000L : 10000L);
                currentState = STATE_STARTING;
                appendLog("* Автоперезапуск через " + (waitMs / 1000L) + " с…");
                Thread.sleep(waitMs);
            } catch (Throwable err) {
                String msg = err.getClass().getSimpleName() + ": " + err.getMessage();
                appendLog("! ОШИБКА: " + msg);
                lastError = msg;
                if (!desiredRunning) break;
                rapidCrashes++;
                if (rapidCrashes >= MAX_RAPID_CRASHES) {
                    currentState = STATE_ERROR;
                    updateNotification("Ошибка: " + msg);
                    desiredRunning = false;
                    break;
                }
                try {
                    Thread.sleep(3000L);
                } catch (InterruptedException ie) {
                    break;
                }
            }
        }
        if (STATE_ERROR.equals(currentState) == false) {
            currentState = STATE_STOPPED;
        }
        synchronized (lock) {
            workerThread = null;
        }
    }

    private void startHealthProbeThread(final int port, final Process proc) {
        Thread probe = new Thread(new Runnable() {
            @Override
            public void run() {
                for (int i = 0; i < 40; i++) {
                    if (!desiredRunning || nodeProcess != proc) return;
                    if (STATE_RUNNING.equals(currentState)) return;
                    try {
                        URL url = new URL("http://127.0.0.1:" + port + "/login");
                        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                        conn.setConnectTimeout(1500);
                        conn.setReadTimeout(2500);
                        conn.setRequestMethod("GET");
                        int code = conn.getResponseCode();
                        conn.disconnect();
                        if (code >= 200 && code < 400) {
                            markRunning(port);
                            return;
                        }
                    } catch (Throwable ignored) {
                    }
                    try {
                        Thread.sleep(1000L);
                    } catch (InterruptedException ie) {
                        return;
                    }
                }
            }
        }, "pult-server-probe");
        probe.setDaemon(true);
        probe.start();
    }

    private void markRunning(int port) {
        if (!desiredRunning) return;
        activePort = port;
        activeUrls = buildUrls(port);
        currentState = STATE_RUNNING;
        String primary = activeUrls.isEmpty() ? ("http://127.0.0.1:" + port) : activeUrls.get(0);
        updateNotification("Работает: " + primary);
        appendLog("* Панель готова: " + primary);
    }

    private void ensureBundleExtracted(File serverDir) throws IOException {
        AssetManager assets = getAssets();
        String assetVersion = readSmallAsset(assets, "pult-server.version").trim();
        File versionFile = new File(serverDir, ".version");
        File serverJs = new File(serverDir, "server.js");
        if (serverJs.exists() && versionFile.exists()) {
            String installedVersion = readSmallFile(versionFile).trim();
            if (!assetVersion.isEmpty() && assetVersion.equals(installedVersion)) {
                return;
            }
        }

        currentState = STATE_EXTRACTING;
        updateNotification("Распаковка сервера (первый запуск)…");
        appendLog("* Распаковка pult-server.zip (версия " + assetVersion + ")…");
        long t0 = System.currentTimeMillis();

        if (!serverDir.exists()) {
            serverDir.mkdirs();
        } else {
            // Remove stale app bundle dirs without touching ../data/pglite
            deleteRecursive(new File(serverDir, ".next"));
            deleteRecursive(new File(serverDir, "node_modules"));
            deleteRecursive(new File(serverDir, "src"));
            deleteRecursive(new File(serverDir, "migrations"));
        }

        String canonicalRoot = serverDir.getCanonicalPath() + File.separator;
        byte[] buf = new byte[65536];
        int filesCount = 0;

        InputStream rawIn = assets.open("pult-server.zip");
        ZipInputStream zis = new ZipInputStream(new BufferedInputStream(rawIn, 65536));
        try {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                String name = entry.getName();
                if (name == null || name.isEmpty() || name.startsWith("/")) continue;
                File outFile = new File(serverDir, name);
                String canonicalOut = outFile.getCanonicalPath();
                if (!canonicalOut.startsWith(canonicalRoot) && !canonicalOut.equals(serverDir.getCanonicalPath())) {
                    throw new IOException("Небезопасный путь в архиве: " + name);
                }
                if (entry.isDirectory()) {
                    outFile.mkdirs();
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null && !parent.exists()) parent.mkdirs();
                    FileOutputStream fos = new FileOutputStream(outFile);
                    try {
                        int n;
                        while ((n = zis.read(buf)) >= 0) {
                            if (n > 0) fos.write(buf, 0, n);
                        }
                    } finally {
                        fos.close();
                    }
                    filesCount++;
                }
                zis.closeEntry();
            }
        } finally {
            zis.close();
        }

        writeSmallFile(versionFile, assetVersion);
        long elapsed = System.currentTimeMillis() - t0;
        appendLog("* Распаковано файлов: " + filesCount + " за " + elapsed + " мс");
    }

    private void killNodeProcess() {
        Process p = nodeProcess;
        nodeProcess = null;
        if (p == null) return;
        try {
            p.destroy();
            if (!p.waitFor(2500L, TimeUnit.MILLISECONDS)) {
                p.destroyForcibly();
            }
        } catch (Throwable ignored) {
            try {
                p.destroyForcibly();
            } catch (Throwable ignored2) {
            }
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            Object pmObj = getSystemService(Context.POWER_SERVICE);
            if (pmObj instanceof PowerManager) {
                wakeLock = ((PowerManager) pmObj).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "pult:server");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Throwable ignored) {
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {
        }
        wakeLock = null;
    }

    private void ensureForeground(String text) {
        Notification notification = buildNotification(text);
        boolean started = false;
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                Method m = Service.class.getMethod(
                        "startForeground", int.class, Notification.class, int.class);
                m.invoke(this,
                        Integer.valueOf(NOTIFICATION_ID),
                        notification,
                        Integer.valueOf(FGS_TYPE_DATA_SYNC));
                started = true;
            } catch (Throwable ignored) {
            }
        }
        if (!started) {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void updateNotification(String text) {
        try {
            Object svc = getSystemService(Context.NOTIFICATION_SERVICE);
            if (svc instanceof NotificationManager) {
                ((NotificationManager) svc).notify(NOTIFICATION_ID, buildNotification(text));
            }
        } catch (Throwable ignored) {
        }
    }

    private void stopForegroundCompat() {
        try {
            stopForeground(true);
        } catch (Throwable ignored) {
        }
    }

    private Notification buildNotification(String text) {
        if (Build.VERSION.SDK_INT >= 26) {
            Object svc = getSystemService(Context.NOTIFICATION_SERVICE);
            if (svc instanceof NotificationManager) {
                NotificationChannel channel = new NotificationChannel(
                        CHANNEL_ID, "Пульт Сервер", NotificationManager.IMPORTANCE_LOW);
                ((NotificationManager) svc).createNotificationChannel(channel);
            }
        }
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent pi = PendingIntent.getActivity(this, NOTIFICATION_ID, openIntent, piFlags);

        Notification.Builder builder = (Build.VERSION.SDK_INT >= 26)
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setContentTitle("Пульт Сервер");
        builder.setContentText(text);
        builder.setSmallIcon(17301651);
        builder.setOngoing(true);
        builder.setContentIntent(pi);
        return builder.build();
    }

    private static List<String> buildUrls(int port) {
        List<String> urls = new ArrayList<String>();
        for (String ip : ServerPrefs.getLanIps()) {
            urls.add("http://" + ip + ":" + port);
        }
        String local = "http://127.0.0.1:" + port;
        if (!urls.contains(local)) {
            urls.add(local);
        }
        return urls;
    }

    private static String readSmallAsset(AssetManager assets, String name) throws IOException {
        InputStream in = assets.open(name);
        try {
            return readAllUtf8(in);
        } finally {
            in.close();
        }
    }

    private static String readSmallFile(File f) throws IOException {
        FileInputStream in = new FileInputStream(f);
        try {
            return readAllUtf8(in);
        } finally {
            in.close();
        }
    }

    private static String readAllUtf8(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[1024];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n > 0) out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void writeSmallFile(File f, String content) throws IOException {
        FileOutputStream fos = new FileOutputStream(f);
        try {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        } finally {
            fos.close();
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursive(child);
                }
            }
        }
        f.delete();
    }
}
