package android.os;

public final class Parcel {
    private Parcel() {}
    public static Parcel obtain() { throw new RuntimeException("Stub!"); }
    public void recycle() { throw new RuntimeException("Stub!"); }
    public void writeInterfaceToken(String interfaceName) { throw new RuntimeException("Stub!"); }
    public void enforceInterface(String interfaceName) { throw new RuntimeException("Stub!"); }
    public void writeStrongBinder(IBinder val) { throw new RuntimeException("Stub!"); }
    public IBinder readStrongBinder() { throw new RuntimeException("Stub!"); }
    public void writeInt(int val) { throw new RuntimeException("Stub!"); }
    public int readInt() { throw new RuntimeException("Stub!"); }
    public void writeLong(long val) { throw new RuntimeException("Stub!"); }
    public void writeString(String val) { throw new RuntimeException("Stub!"); }
    public String readString() { throw new RuntimeException("Stub!"); }
    public void writeStringArray(String[] val) { throw new RuntimeException("Stub!"); }
    public void readException() { throw new RuntimeException("Stub!"); }
    public void writeNoException() { throw new RuntimeException("Stub!"); }
}
