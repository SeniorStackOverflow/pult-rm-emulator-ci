package android.content;

public class ContextWrapper extends Context {
    public Context getApplicationContext() { return null; }
    public SharedPreferences getSharedPreferences(String name, int mode) { return null; }
    public Object getSystemService(String name) { return null; }
    public java.io.File getFilesDir() { return null; }
    public java.io.File getCacheDir() { return null; }
    public android.content.res.AssetManager getAssets() { return null; }
    public android.content.pm.ApplicationInfo getApplicationInfo() { return null; }
    public android.content.res.Resources getResources() { return null; }
    public void startActivity(Intent intent) {}
    public ComponentName startService(Intent intent) { return null; }
    public ComponentName startForegroundService(Intent intent) { return null; }
}
