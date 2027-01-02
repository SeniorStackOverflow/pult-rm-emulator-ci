package dev.pult.sdk;

import android.os.Binder;
import android.os.Bundle;
import android.os.Parcel;
import android.os.RemoteException;

/**
 * Minimal IShizukuApplication callback Binder sent during attachApplication().
 * Handles bindApplication (tx 2) and dispatchRequestPermissionResult (tx 3).
 */
final class ShizukuAppBinder extends Binder {
    private static final String DESCRIPTOR = "moe.shizuku.server.IShizukuApplication";
    private static final int TX_BIND_APPLICATION = 2;
    private static final int TX_DISPATCH_PERMISSION_RESULT = 3;

    protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
        if (code == TX_BIND_APPLICATION) {
            data.enforceInterface(DESCRIPTOR);
            Bundle bundle = data.readInt() != 0 ? Bundle.CREATOR.createFromParcel(data) : null;
            ShizukuBridge.onBindApplication(bundle);
            return true;
        }
        if (code == TX_DISPATCH_PERMISSION_RESULT) {
            data.enforceInterface(DESCRIPTOR);
            int requestCode = data.readInt();
            Bundle bundle = data.readInt() != 0 ? Bundle.CREATOR.createFromParcel(data) : null;
            ShizukuBridge.onPermissionResult(requestCode, bundle);
            return true;
        }
        return super.onTransact(code, data, reply, flags);
    }
}
