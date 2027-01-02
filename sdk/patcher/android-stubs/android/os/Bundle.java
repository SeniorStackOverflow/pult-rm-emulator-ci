package android.os;

public final class Bundle implements Parcelable {
    public static final Creator<Bundle> CREATOR = null;

    public Bundle() { throw new RuntimeException("Stub!"); }
    public void setClassLoader(ClassLoader loader) { throw new RuntimeException("Stub!"); }
    public <T extends Parcelable> T getParcelable(String key) { throw new RuntimeException("Stub!"); }
    public void putParcelable(String key, Parcelable value) { throw new RuntimeException("Stub!"); }
    public void putInt(String key, int value) { throw new RuntimeException("Stub!"); }
    public int getInt(String key, int defaultValue) { throw new RuntimeException("Stub!"); }
    public void putString(String key, String value) { throw new RuntimeException("Stub!"); }
    public String getString(String key) { throw new RuntimeException("Stub!"); }
    public boolean getBoolean(String key, boolean defaultValue) { throw new RuntimeException("Stub!"); }
    public int describeContents() { throw new RuntimeException("Stub!"); }
    public void writeToParcel(Parcel dest, int flags) { throw new RuntimeException("Stub!"); }
}
