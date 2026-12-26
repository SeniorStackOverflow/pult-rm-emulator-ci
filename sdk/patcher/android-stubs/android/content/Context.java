package android.content;

public abstract class Context {
    public static final String CONNECTIVITY_SERVICE = "connectivity";
    public static final String NOTIFICATION_SERVICE = "notification";

    public abstract String getPackageName();
    public abstract Context getApplicationContext();
    public abstract Object getSystemService(String name);
    public abstract ComponentName startService(Intent service);
    public abstract ComponentName startForegroundService(Intent service);
}
