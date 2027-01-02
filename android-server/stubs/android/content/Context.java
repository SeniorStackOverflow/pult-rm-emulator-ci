package android.content;

import android.content.res.AssetManager;
import android.content.pm.ApplicationInfo;
import android.content.res.Resources;
import java.io.File;

public abstract class Context {
    public static final int MODE_PRIVATE = 0;
    public static final String POWER_SERVICE = "power";
    public static final String NOTIFICATION_SERVICE = "notification";
    public static final String CLIPBOARD_SERVICE = "clipboard";

    public abstract Context getApplicationContext();
    public abstract SharedPreferences getSharedPreferences(String name, int mode);
    public abstract Object getSystemService(String name);
    public abstract File getFilesDir();
    public abstract File getCacheDir();
    public abstract AssetManager getAssets();
    public abstract ApplicationInfo getApplicationInfo();
    public abstract Resources getResources();
    public abstract void startActivity(Intent intent);
    public abstract ComponentName startService(Intent intent);
    public abstract ComponentName startForegroundService(Intent intent);
}
