package android.net;

public class ConnectivityManager {
    public void registerDefaultNetworkCallback(NetworkCallback networkCallback) {
        throw new RuntimeException("Stub!");
    }

    public void registerNetworkCallback(NetworkRequest request, NetworkCallback networkCallback) {
        throw new RuntimeException("Stub!");
    }

    public static class NetworkCallback {
        public NetworkCallback() {}
        public void onAvailable(Network network) {}
        public void onLost(Network network) {}
        public void onCapabilitiesChanged(Network network, NetworkCapabilities networkCapabilities) {}
    }
}
