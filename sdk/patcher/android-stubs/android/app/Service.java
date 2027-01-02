package android.app;

import android.content.ContextWrapper;
import android.content.Intent;
import android.os.IBinder;

public abstract class Service extends ContextWrapper {
    public static final int START_STICKY = 1;

    public Service() { super(null); }
    public void onCreate() {}
    public void onDestroy() {}
    public boolean onUnbind(Intent intent) { throw new RuntimeException("Stub!"); }
    public int onStartCommand(Intent intent, int flags, int startId) { throw new RuntimeException("Stub!"); }
    public abstract IBinder onBind(Intent intent);
    public final void startForeground(int id, Notification notification) { throw new RuntimeException("Stub!"); }
}
