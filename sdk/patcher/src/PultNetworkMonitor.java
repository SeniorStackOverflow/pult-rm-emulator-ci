package dev.pult.sdk;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;

/**
 * Registers a ConnectivityManager.NetworkCallback so PultClient sleeps with
 * zero battery drain while offline and wakes immediately when connectivity returns.
 */
public final class PultNetworkMonitor extends ConnectivityManager.NetworkCallback {
    private static volatile boolean registered;
    private final PultClient client;

    private PultNetworkMonitor(PultClient client) {
        this.client = client;
    }

    public static void register(Context context, PultClient client) {
        if (registered || context == null || client == null) return;
        try {
            Object svc = context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (!(svc instanceof ConnectivityManager)) return;
            ConnectivityManager cm = (ConnectivityManager) svc;
            PultNetworkMonitor callback = new PultNetworkMonitor(client);
            if (Build.VERSION.SDK_INT >= 24) {
                cm.registerDefaultNetworkCallback(callback);
            } else if (Build.VERSION.SDK_INT >= 21) {
                NetworkRequest request = new NetworkRequest.Builder()
                        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        .build();
                cm.registerNetworkCallback(request, callback);
            }
            registered = true;
        } catch (Throwable ignored) {
        }
    }

    public void onAvailable(Network network) {
        client.onNetworkAvailable();
    }

    public void onLost(Network network) {
        client.onNetworkLost();
    }

    public void onCapabilitiesChanged(Network network, NetworkCapabilities networkCapabilities) {
        if (networkCapabilities != null
                && networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
            client.onNetworkAvailable();
        }
    }
}
