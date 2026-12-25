package dev.pult.sdk;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.IBinder;
import moe.shizuku.api.BinderContainer;

/**
 * Receives the privileged Shizuku IBinder (ADB uid 2000 or root uid 0) when Shizuku
 * calls content://<package>.shizuku with method="sendBinder".
 */
public final class PultShizukuProvider extends ContentProvider {
    private static final String METHOD_SEND_BINDER = "sendBinder";
    private static final String METHOD_GET_BINDER = "getBinder";
    private static final String EXTRA_BINDER = "moe.shizuku.privileged.api.intent.extra.BINDER";

    public boolean onCreate() {
        return true;
    }

    public Bundle call(String method, String arg, Bundle extras) {
        if (METHOD_GET_BINDER.equals(method)) {
            IBinder binder = ShizukuBridge.getBinder();
            if (binder == null || !binder.pingBinder()) return null;
            Bundle reply = new Bundle();
            reply.putParcelable(EXTRA_BINDER, new BinderContainer(binder));
            return reply;
        }
        if (METHOD_SEND_BINDER.equals(method)) {
            if (extras == null) return null;
            try {
                extras.setClassLoader(BinderContainer.class.getClassLoader());
                BinderContainer container = extras.getParcelable(EXTRA_BINDER);
                if (container != null && container.binder != null) {
                    ShizukuBridge.onBinderReceived(container.binder, getContext());
                }
            } catch (Throwable ignored) {
            }
            return new Bundle();
        }
        return null;
    }

    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return null;
    }

    public String getType(Uri uri) {
        return null;
    }

    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
