package android.os;

public interface IBinder {
    int FIRST_CALL_TRANSACTION = 1;
    boolean pingBinder();
    boolean transact(int code, Parcel data, Parcel reply, int flags) throws RemoteException;
}
