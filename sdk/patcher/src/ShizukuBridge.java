package dev.pult.sdk;

import android.content.Context;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.ParcelFileDescriptor;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Zero-dependency Binder client for the official Shizuku service
 * (moe.shizuku.server.IShizukuService). Enables sanctioned ADB-level (uid 2000)
 * operations without root when the user authorizes this app in Shizuku.
 */
final class ShizukuBridge {
    private static final String SERVICE_DESCRIPTOR = "moe.shizuku.server.IShizukuService";
    private static final String REMOTE_PROCESS_DESCRIPTOR = "moe.shizuku.server.IRemoteProcess";

    private static final int TX_GET_VERSION = IBinder.FIRST_CALL_TRANSACTION + 2; // 3
    private static final int TX_GET_UID = IBinder.FIRST_CALL_TRANSACTION + 3; // 4
    private static final int TX_NEW_PROCESS = IBinder.FIRST_CALL_TRANSACTION + 7; // 8
    private static final int TX_ATTACH_V11 = 14;
    private static final int TX_REQUEST_PERMISSION = IBinder.FIRST_CALL_TRANSACTION + 14; // 15
    private static final int TX_CHECK_SELF_PERMISSION = IBinder.FIRST_CALL_TRANSACTION + 15; // 16
    private static final int TX_ATTACH_V13 = IBinder.FIRST_CALL_TRANSACTION + 17; // 18

    private static final int PROC_TX_GET_OUTPUT_STREAM = IBinder.FIRST_CALL_TRANSACTION; // 1
    private static final int PROC_TX_GET_INPUT_STREAM = IBinder.FIRST_CALL_TRANSACTION + 1; // 2
    private static final int PROC_TX_GET_ERROR_STREAM = IBinder.FIRST_CALL_TRANSACTION + 2; // 3
    private static final int PROC_TX_WAIT_FOR = IBinder.FIRST_CALL_TRANSACTION + 3; // 4
    private static final int PROC_TX_EXIT_VALUE = IBinder.FIRST_CALL_TRANSACTION + 4; // 5
    private static final int PROC_TX_DESTROY = IBinder.FIRST_CALL_TRANSACTION + 5; // 6
    private static final int PROC_TX_WAIT_FOR_TIMEOUT = IBinder.FIRST_CALL_TRANSACTION + 7; // 8

    private static final String ATTACH_API_VERSION = "shizuku:attach-api-version";
    private static final String ATTACH_PACKAGE_NAME = "shizuku:attach-package-name";
    private static final String BIND_UID = "shizuku:attach-reply-uid";
    private static final String BIND_VERSION = "shizuku:attach-reply-version";
    private static final String BIND_PERMISSION_GRANTED = "shizuku:attach-reply-permission-granted";
    private static final String REPLY_ALLOWED = "shizuku:request-permission-reply-allowed";

    private static final int SERVER_API_VERSION = 13;
    private static final int MAX_STDOUT_BYTES = 8 * 1024 * 1024;
    private static final int MAX_STDERR_BYTES = 256 * 1024;

    private static volatile IBinder serviceBinder;
    private static volatile boolean attached;
    private static volatile boolean permissionGranted;
    private static volatile int serverUid = -1;
    private static volatile int serverVersion = -1;
    private static volatile String lastPackageName;
    private static volatile String suPath;
    private static volatile boolean rootGranted;
    private static final String[] SU_PATHS = {
        "/system/bin/su",
        "/system/xbin/su",
        "/sbin/su",
        "/su/bin/su",
        "/vendor/bin/su",
    };
    private static final ShizukuAppBinder APP_BINDER = new ShizukuAppBinder();

    static final class ExecResult {
        final int exitCode;
        final byte[] stdout;
        final String stderr;

        ExecResult(int exitCode, byte[] stdout, String stderr) {
            this.exitCode = exitCode;
            this.stdout = stdout == null ? new byte[0] : stdout;
            this.stderr = stderr == null ? "" : stderr;
        }

        String stdoutText() {
            try {
                return new String(stdout, "UTF-8");
            } catch (Throwable ignored) {
                return new String(stdout);
            }
        }
    }

    static synchronized void onBinderReceived(IBinder binder, Context ctx) {
        if (binder == null) {
            serviceBinder = null;
            attached = false;
            permissionGranted = false;
            serverUid = -1;
            serverVersion = -1;
            return;
        }
        serviceBinder = binder;
        attached = false;
        String pkg = ctx != null ? ctx.getPackageName() : resolvePackageName();
        lastPackageName = pkg;
        try {
            if (pkg != null && !pkg.isEmpty()) {
                attached = attachV13(binder, pkg);
                if (!attached) attached = attachV11(binder, pkg);
            }
        } catch (Throwable ignored) {
        }
        refreshState();
    }

    static void onBindApplication(Bundle data) {
        if (data == null) return;
        serverUid = data.getInt(BIND_UID, -1);
        serverVersion = data.getInt(BIND_VERSION, -1);
        permissionGranted = data.getBoolean(BIND_PERMISSION_GRANTED, false);
        attached = true;
        if (permissionGranted) {
            PultPermissionBootstrap.grantSelfPrivilegedPermissionsAsync(null);
        }
    }

    static void onPermissionResult(int requestCode, Bundle data) {
        if (data == null) return;
        permissionGranted = data.getBoolean(REPLY_ALLOWED, false);
        if (permissionGranted) {
            if (serverUid < 0) refreshState();
            PultPermissionBootstrap.grantSelfPrivilegedPermissionsAsync(null);
        }
    }

    static IBinder getBinder() {
        IBinder b = serviceBinder;
        if (b != null && b.pingBinder()) return b;
        // Fallback: if host app already bundles official rikka.shizuku.Shizuku
        try {
            Class<?> cls = Class.forName("rikka.shizuku.Shizuku");
            Object obj = cls.getMethod("getBinder").invoke(null);
            if (obj instanceof IBinder) {
                IBinder found = (IBinder) obj;
                if (found.pingBinder()) {
                    serviceBinder = found;
                    if (!attached) {
                        String pkg = resolvePackageName();
                        if (pkg != null && !pkg.isEmpty()) {
                            try {
                                attached = attachV13(found, pkg);
                            } catch (Throwable ignored) {
                            }
                        }
                    }
                    return found;
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static boolean isConnected() {
        return getBinder() != null;
    }

    static boolean hasSuBinary() {
        String cached = suPath;
        if (cached != null) return true;
        for (int i = 0; i < SU_PATHS.length; i++) {
            try {
                File f = new File(SU_PATHS[i]);
                if (f.exists() && f.canExecute()) {
                    suPath = SU_PATHS[i];
                    return true;
                }
            } catch (Throwable ignored) {
            }
        }
        return false;
    }

    static boolean probeRootSu() {
        if (!hasSuBinary()) return false;
        try {
            ExecResult res = execViaSu(suPath, new String[]{"id"}, null, 5);
            boolean ok = res.exitCode == 0 && res.stdoutText().contains("uid=0");
            rootGranted = ok;
            return ok;
        } catch (Throwable ignored) {
            rootGranted = false;
            return false;
        }
    }

    static boolean isRootReady() {
        return rootGranted && suPath != null;
    }

    static boolean isReady() {
        IBinder b = getBinder();
        if (b != null) {
            if (permissionGranted) return true;
            refreshState();
            if (permissionGranted) return true;
        }
        return isRootReady();
    }

    static int getServerUid() {
        if (getBinder() != null) {
            if (serverUid < 0) refreshState();
            if (serverUid >= 0) return serverUid;
        }
        if (isRootReady()) return 0;
        return -1;
    }

    static void refreshState() {
        IBinder b = getBinder();
        if (b == null) {
            serverUid = -1;
            permissionGranted = false;
            return;
        }
        if (serverUid < 0) {
            try {
                serverUid = queryInt(b, TX_GET_UID, -1);
            } catch (Throwable ignored) {
            }
        }
        if (serverVersion < 0) {
            try {
                serverVersion = queryInt(b, TX_GET_VERSION, -1);
            } catch (Throwable ignored) {
            }
        }
        try {
            permissionGranted = queryBoolean(b, TX_CHECK_SELF_PERMISSION);
        } catch (Throwable ignored) {
        }
    }

    static boolean requestPermission() {
        IBinder b = getBinder();
        if (b == null) return false;
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeInt(7001);
            b.transact(TX_REQUEST_PERMISSION, data, reply, 0);
            reply.readException();
            return true;
        } catch (Throwable ignored) {
            return false;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    static String[] capabilities() {
        List<String> list = new ArrayList<String>();
        if (isReady()) {
            if (getBinder() != null && permissionGranted) {
                list.add("shizuku_ready");
            } else if (isRootReady()) {
                list.add("root_su");
            }
            int uid = getServerUid();
            if (uid >= 0) list.add("adb_uid" + uid);
            list.add("screenshot");
            list.add("install_app");
            list.add("terminate_app");
            list.add("file_transfer");
        } else if (isConnected()) {
            list.add("shizuku_available");
            list.add("launch_app");
            list.add("vibrate");
            list.add("notify");
            list.add("file_transfer");
        } else {
            list.add("launch_app");
            list.add("vibrate");
            list.add("notify");
            list.add("file_transfer");
        }
        return list.toArray(new String[list.size()]);
    }

    static String statusSummary() {
        if (isRootReady() && !(getBinder() != null && permissionGranted)) {
            return "Root (su, uid=0) активен: доступны screencap, uiautomator, input, pm install, am force-stop, list_apps и shell.";
        }
        if (!isConnected()) {
            return "Shizuku не подключён" + (hasSuBinary() ? " (обнаружен su — запрос root выполняется при запуске)" : "")
                    + ". Установите и запустите Shizuku через «Беспроводную отладку» (Android 11+), "
                    + "затем перезапустите это приложение. Пока доступны стандартные функции Android.";
        }
        if (!isReady()) {
            return "Shizuku обнаружен (uid=" + getServerUid() + ", v" + serverVersion + "), но разрешение ещё не выдано. "
                    + "Нажмите «Доступ Shizuku (ADB)» в панели и подтвердите на экране телефона.";
        }
        return "Shizuku активен: uid=" + getServerUid() + " (уровень ADB без root), api v" + serverVersion
                + ". Доступны screencap, pm install, am force-stop, list_apps и shell.";
    }

    static ExecResult execText(String[] cmd, long timeoutSeconds) throws Exception {
        return execWithStdin(cmd, null, timeoutSeconds);
    }

    static ExecResult execBytes(String[] cmd, long timeoutSeconds) throws Exception {
        return execWithStdin(cmd, null, timeoutSeconds);
    }

    private static String shellQuote(String s) {
        if (s == null) return "''";
        return "'" + s.replace("'", "'\"'\"'") + "'";
    }

    private static ExecResult execViaSu(String binary, String[] cmd, final byte[] stdinBytes, long timeoutSeconds) throws Exception {
        return execViaSuStream(binary, cmd, stdinBytes, null, timeoutSeconds);
    }

    private static ExecResult execViaSuStream(
            String binary,
            String[] cmd,
            final byte[] stdinBytes,
            final File stdinFile,
            long timeoutSeconds) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < cmd.length; i++) {
            if (i > 0) sb.append(' ');
            sb.append(shellQuote(cmd[i]));
        }
        Process proc = Runtime.getRuntime().exec(new String[]{binary, "-c", sb.toString()});
        try {
            final ByteArrayOutputStream stdoutBuf = new ByteArrayOutputStream();
            final ByteArrayOutputStream stderrBuf = new ByteArrayOutputStream();
            Thread tOut = startStreamReader(proc.getInputStream(), stdoutBuf, MAX_STDOUT_BYTES);
            Thread tErr = startStreamReader(proc.getErrorStream(), stderrBuf, MAX_STDERR_BYTES);
            if (stdinBytes != null || stdinFile != null) {
                OutputStream os = proc.getOutputStream();
                try {
                    if (stdinFile != null) {
                        copyFileToStream(stdinFile, os);
                    } else {
                        os.write(stdinBytes);
                    }
                    os.flush();
                } finally {
                    try {
                        os.close();
                    } catch (Throwable ignored) {
                    }
                }
            }
            boolean finished = proc.waitFor(timeoutSeconds, TimeUnit.SECONDS);
            if (!finished) {
                proc.destroyForcibly();
                tOut.join(1000);
                tErr.join(1000);
                return new ExecResult(124, stdoutBuf.toByteArray(),
                        new String(stderrBuf.toByteArray(), "UTF-8") + "\n[timeout " + timeoutSeconds + "s]");
            }
            int code = proc.exitValue();
            tOut.join(3000);
            tErr.join(2000);
            return new ExecResult(code, stdoutBuf.toByteArray(), new String(stderrBuf.toByteArray(), "UTF-8"));
        } finally {
            try {
                proc.destroy();
            } catch (Throwable ignored) {
            }
        }
    }

    private static void copyFileToStream(File file, OutputStream out) throws Exception {
        FileInputStream fis = new FileInputStream(file);
        try {
            byte[] buf = new byte[65536];
            int n;
            while ((n = fis.read(buf)) >= 0) {
                if (n > 0) out.write(buf, 0, n);
            }
        } finally {
            try {
                fis.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static Thread startStreamReader(final InputStream in, final ByteArrayOutputStream sink, final int maxBytes) {
        Thread t = new Thread(new Runnable() {
            public void run() {
                try {
                    byte[] buf = new byte[8192];
                    int total = 0;
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        int allow = Math.min(n, maxBytes - total);
                        if (allow > 0) {
                            sink.write(buf, 0, allow);
                            total += allow;
                        }
                        if (total >= maxBytes) break;
                    }
                } catch (Throwable ignored) {
                }
            }
        });
        t.setDaemon(true);
        t.start();
        return t;
    }

    static ExecResult execWithInputFile(String[] cmd, File stdinFile, long timeoutSeconds) throws Exception {
        if (stdinFile == null || !stdinFile.isFile()) {
            throw new IllegalArgumentException("stdinFile missing");
        }
        return execWithStdinInternal(cmd, null, stdinFile, timeoutSeconds);
    }

    static ExecResult execWithStdin(String[] cmd, final byte[] stdinBytes, long timeoutSeconds) throws Exception {
        return execWithStdinInternal(cmd, stdinBytes, null, timeoutSeconds);
    }

    private static ExecResult execWithStdinInternal(
            String[] cmd,
            final byte[] stdinBytes,
            final File stdinFile,
            long timeoutSeconds) throws Exception {
        IBinder service = getBinder();
        if (service == null || !permissionGranted) {
            if (isRootReady()) {
                return execViaSuStream(suPath, cmd, stdinBytes, stdinFile, timeoutSeconds);
            }
            if (service == null) throw new IllegalStateException("shizuku not connected");
            if (!isReady()) throw new IllegalStateException("shizuku permission denied");
        }

        IBinder proc = newRemoteProcess(service, cmd);
        if (proc == null) throw new IllegalStateException("shizuku newProcess returned null");

        ParcelFileDescriptor pfdIn = null;
        ParcelFileDescriptor pfdErr = null;
        ParcelFileDescriptor pfdOut = null;
        try {
            pfdIn = getProcessPfd(proc, PROC_TX_GET_INPUT_STREAM);
            pfdErr = getProcessPfd(proc, PROC_TX_GET_ERROR_STREAM);

            final ByteArrayOutputStream stdoutBuf = new ByteArrayOutputStream();
            final ByteArrayOutputStream stderrBuf = new ByteArrayOutputStream();

            Thread tOut = pfdIn != null ? startPipeReader(pfdIn, stdoutBuf, MAX_STDOUT_BYTES) : null;
            Thread tErr = pfdErr != null ? startPipeReader(pfdErr, stderrBuf, MAX_STDERR_BYTES) : null;

            if (stdinBytes != null || stdinFile != null) {
                pfdOut = getProcessPfd(proc, PROC_TX_GET_OUTPUT_STREAM);
                if (pfdOut != null) {
                    OutputStream os = new ParcelFileDescriptor.AutoCloseOutputStream(pfdOut);
                    pfdOut = null; // owned by stream now
                    try {
                        if (stdinFile != null) {
                            copyFileToStream(stdinFile, os);
                        } else {
                            os.write(stdinBytes);
                        }
                        os.flush();
                    } finally {
                        try {
                            os.close();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            }

            boolean finished = waitForTimeout(proc, timeoutSeconds);
            if (!finished) {
                destroyRemoteProcess(proc);
                if (tOut != null) tOut.join(1000);
                if (tErr != null) tErr.join(1000);
                return new ExecResult(124, stdoutBuf.toByteArray(),
                        new String(stderrBuf.toByteArray(), "UTF-8") + "\n[timeout " + timeoutSeconds + "s]");
            }
            int code = readExitValue(proc);
            if (tOut != null) tOut.join(3000);
            if (tErr != null) tErr.join(2000);
            return new ExecResult(code, stdoutBuf.toByteArray(), new String(stderrBuf.toByteArray(), "UTF-8"));
        } finally {
            closeQuietly(pfdOut);
            closeQuietly(pfdIn);
            closeQuietly(pfdErr);
            destroyRemoteProcess(proc);
        }
    }

    private static boolean attachV13(IBinder binder, String packageName) throws Exception {
        Bundle args = new Bundle();
        args.putInt(ATTACH_API_VERSION, SERVER_API_VERSION);
        args.putString(ATTACH_PACKAGE_NAME, packageName);
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeStrongBinder(APP_BINDER);
            data.writeInt(1);
            args.writeToParcel(data, 0);
            boolean ok = binder.transact(TX_ATTACH_V13, data, reply, 0);
            reply.readException();
            return ok;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static boolean attachV11(IBinder binder, String packageName) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeStrongBinder(APP_BINDER);
            data.writeString(packageName);
            boolean ok = binder.transact(TX_ATTACH_V11, data, reply, 0);
            reply.readException();
            return ok;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static int queryInt(IBinder binder, int tx, int fallback) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            boolean ok = binder.transact(tx, data, reply, 0);
            reply.readException();
            return ok ? reply.readInt() : fallback;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static boolean queryBoolean(IBinder binder, int tx) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            boolean ok = binder.transact(tx, data, reply, 0);
            reply.readException();
            return ok && reply.readInt() != 0;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static IBinder newRemoteProcess(IBinder service, String[] cmd) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeStringArray(cmd);
            data.writeStringArray(null);
            data.writeString(null);
            service.transact(TX_NEW_PROCESS, data, reply, 0);
            reply.readException();
            return reply.readStrongBinder();
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static ParcelFileDescriptor getProcessPfd(IBinder proc, int tx) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(REMOTE_PROCESS_DESCRIPTOR);
            proc.transact(tx, data, reply, 0);
            reply.readException();
            if (reply.readInt() != 0) {
                return ParcelFileDescriptor.CREATOR.createFromParcel(reply);
            }
            return null;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static boolean waitForTimeout(IBinder proc, long timeoutSeconds) {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(REMOTE_PROCESS_DESCRIPTOR);
            data.writeLong(timeoutSeconds);
            data.writeString("SECONDS");
            proc.transact(PROC_TX_WAIT_FOR_TIMEOUT, data, reply, 0);
            reply.readException();
            return reply.readInt() != 0;
        } catch (Throwable ignored) {
            return waitForFallback(proc);
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static boolean waitForFallback(IBinder proc) {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(REMOTE_PROCESS_DESCRIPTOR);
            proc.transact(PROC_TX_WAIT_FOR, data, reply, 0);
            reply.readException();
            return true;
        } catch (Throwable ignored) {
            return false;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static int readExitValue(IBinder proc) throws Exception {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(REMOTE_PROCESS_DESCRIPTOR);
            proc.transact(PROC_TX_EXIT_VALUE, data, reply, 0);
            reply.readException();
            return reply.readInt();
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static void destroyRemoteProcess(IBinder proc) {
        if (proc == null) return;
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(REMOTE_PROCESS_DESCRIPTOR);
            proc.transact(PROC_TX_DESTROY, data, reply, 0);
            reply.readException();
        } catch (Throwable ignored) {
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static Thread startPipeReader(final ParcelFileDescriptor pfd, final ByteArrayOutputStream sink, final int maxBytes) {
        Thread t = new Thread(new Runnable() {
            public void run() {
                InputStream in = null;
                try {
                    in = new ParcelFileDescriptor.AutoCloseInputStream(pfd);
                    byte[] buf = new byte[8192];
                    int total = 0;
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        int allow = Math.min(n, maxBytes - total);
                        if (allow > 0) {
                            sink.write(buf, 0, allow);
                            total += allow;
                        }
                        if (total >= maxBytes) break;
                    }
                } catch (Throwable ignored) {
                } finally {
                    if (in != null) {
                        try {
                            in.close();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            }
        });
        t.setDaemon(true);
        t.start();
        return t;
    }

    private static void closeQuietly(ParcelFileDescriptor pfd) {
        if (pfd != null) {
            try {
                pfd.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static String resolvePackageName() {
        if (lastPackageName != null && !lastPackageName.isEmpty()) return lastPackageName;
        try {
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object app = at.getMethod("currentApplication").invoke(null);
            if (app == null) return null;
            Object name = app.getClass().getMethod("getPackageName").invoke(app);
            return name == null ? null : String.valueOf(name);
        } catch (Throwable ignored) {
            return null;
        }
    }
}
