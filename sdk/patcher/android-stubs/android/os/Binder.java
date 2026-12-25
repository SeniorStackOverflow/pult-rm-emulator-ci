package android.os;

public class Binder implements IBinder {
    public Binder() { throw new RuntimeException("Stub!"); }
    public boolean pingBinder() { throw new RuntimeException("Stub!"); }
    public boolean transact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
        throw new RuntimeException("Stub!");
    }
    protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
        throw new RuntimeException("Stub!");
    }
}
