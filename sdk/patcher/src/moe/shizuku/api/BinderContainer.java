package moe.shizuku.api;

import android.os.IBinder;
import android.os.Parcel;
import android.os.Parcelable;

/**
 * Exact wire-compatible BinderContainer expected by Shizuku server when calling
 * ContentProvider.call("sendBinder", ...) / "getBinder".
 */
public class BinderContainer implements Parcelable {
    public IBinder binder;

    public BinderContainer(IBinder binder) {
        this.binder = binder;
    }

    public int describeContents() {
        return 0;
    }

    public void writeToParcel(Parcel dest, int flags) {
        dest.writeStrongBinder(this.binder);
    }

    protected BinderContainer(Parcel in) {
        this.binder = in.readStrongBinder();
    }

    public static final Creator<BinderContainer> CREATOR = new Creator<BinderContainer>() {
        public BinderContainer createFromParcel(Parcel source) {
            return new BinderContainer(source);
        }

        public BinderContainer[] newArray(int size) {
            return new BinderContainer[size];
        }
    };
}
