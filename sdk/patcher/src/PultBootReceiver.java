package dev.pult.sdk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Optional boot/package-update receiver (--autostart) to resume PultClient.
 */
public final class PultBootReceiver extends BroadcastReceiver {
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (!"android.intent.action.BOOT_COMPLETED".equals(action)
                && !"android.intent.action.QUICKBOOT_POWERON".equals(action)
                && !"com.htc.intent.action.QUICKBOOT_POWERON".equals(action)
                && !"android.intent.action.MY_PACKAGE_REPLACED".equals(action)) {
            return;
        }
        if (!Config.ENABLED) return;
        Context appCtx = context.getApplicationContext();
        if (appCtx == null) appCtx = context;
        if (Config.FOREGROUND_SERVICE) {
            try {
                Intent svc = new Intent(appCtx, PultForegroundService.class);
                if (Build.VERSION.SDK_INT >= 26) {
                    appCtx.startForegroundService(svc);
                } else {
                    appCtx.startService(svc);
                }
                return;
            } catch (Throwable ignored) {
                // Android 15 (API 35) restricts FGS launches from BOOT_COMPLETED; fall back to Injected.start.
            }
        }
        Injected.start(appCtx);
    }
}
