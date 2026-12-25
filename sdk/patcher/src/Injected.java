package dev.pult.sdk;

/**
 * Точка входа, вызываемая из PultApp.attachBaseContext.
 * Обёрнуто в try/catch: сбой SDK не должен ронять приложение-хост.
 */
public final class Injected {
    private static PultClient client;

    public static void start() {
        if (client != null) return;
        try {
            InjectedActions actions = new InjectedActions();
            client = new PultClient(Config.BASE_URL, Config.TOKEN, Config.ENABLED, actions);
            actions.setClient(client);
            client.setCapabilityProvider(new PultClient.CapabilityProvider() {
                public String[] capabilities() {
                    return ShizukuBridge.capabilities();
                }
            });
            client.start();
        } catch (Throwable ignored) {
        }
    }

    private Injected() {
    }
}
