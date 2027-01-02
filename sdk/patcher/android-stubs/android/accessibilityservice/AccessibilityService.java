package android.accessibilityservice;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.view.accessibility.AccessibilityEvent;

public abstract class AccessibilityService extends Service {
    protected void onServiceConnected() {}
    public abstract void onAccessibilityEvent(AccessibilityEvent event);
    public abstract void onInterrupt();
    public final boolean performGlobalAction(int action) { throw new RuntimeException("Stub!"); }
    public IBinder onBind(Intent intent) { throw new RuntimeException("Stub!"); }
}
