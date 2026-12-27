package android.content;

public interface SharedPreferences {
    int getInt(String key, int defValue);
    String getString(String key, String defValue);
    boolean getBoolean(String key, boolean defValue);
    Editor edit();

    interface Editor {
        Editor putInt(String key, int value);
        Editor putString(String key, String value);
        Editor putBoolean(String key, boolean value);
        void apply();
    }
}
