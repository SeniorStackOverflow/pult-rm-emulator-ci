package android.os;

public class PowerManager {
    public static final int PARTIAL_WAKE_LOCK = 1;
    public WakeLock newWakeLock(int levelAndFlags, String tag) { return null; }

    public class WakeLock {
        public void setReferenceCounted(boolean value) {}
        public void acquire() {}
        public void release() {}
        public boolean isHeld() { return false; }
    }
}
