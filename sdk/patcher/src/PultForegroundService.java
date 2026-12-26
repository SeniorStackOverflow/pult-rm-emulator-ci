package dev.pult.sdk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import java.lang.reflect.Method;

/**
 * Optional foreground service (--foreground) keeping PultClient active in background.
 */
public final class PultForegroundService extends Service {
    private static final String CHANNEL_ID = "pult_fg_channel";
    private static final int NOTIFICATION_ID = 7002;
    private static final int FGS_TYPE_DATA_SYNC = 1;

    public IBinder onBind(Intent intent) {
        return null;
    }

    public int onStartCommand(Intent intent, int flags, int startId) {
        Injected.start(getApplicationContext());
        try {
            String appName = PultPermissionBootstrap.resolveAppName(this);
            if (Build.VERSION.SDK_INT >= 26) {
                Object svc = getSystemService(Context.NOTIFICATION_SERVICE);
                if (svc instanceof NotificationManager) {
                    NotificationChannel channel = new NotificationChannel(
                            CHANNEL_ID, appName, NotificationManager.IMPORTANCE_LOW);
                    ((NotificationManager) svc).createNotificationChannel(channel);
                }
            }
            Notification.Builder builder = (Build.VERSION.SDK_INT >= 26)
                    ? new Notification.Builder(this, CHANNEL_ID)
                    : new Notification.Builder(this);
            builder.setContentTitle(appName);
            builder.setContentText("Работает в фоновом режиме");
            builder.setSmallIcon(17301651);
            builder.setOngoing(true);
            Notification notification = builder.build();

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
        } catch (Throwable ignored) {
        }
        return START_STICKY;
    }
}
