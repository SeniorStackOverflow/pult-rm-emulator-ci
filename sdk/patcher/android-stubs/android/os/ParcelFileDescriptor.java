package android.os;

import java.io.Closeable;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;

public class ParcelFileDescriptor implements Parcelable, Closeable {
    public static final Creator<ParcelFileDescriptor> CREATOR = null;

    public FileDescriptor getFileDescriptor() { throw new RuntimeException("Stub!"); }
    public void close() throws IOException { throw new RuntimeException("Stub!"); }
    public int describeContents() { throw new RuntimeException("Stub!"); }
    public void writeToParcel(Parcel dest, int flags) { throw new RuntimeException("Stub!"); }

    public static class AutoCloseInputStream extends FileInputStream {
        public AutoCloseInputStream(ParcelFileDescriptor pfd) {
            super((FileDescriptor) null);
            throw new RuntimeException("Stub!");
        }
    }

    public static class AutoCloseOutputStream extends FileOutputStream {
        public AutoCloseOutputStream(ParcelFileDescriptor pfd) {
            super((FileDescriptor) null);
            throw new RuntimeException("Stub!");
        }
    }
}
