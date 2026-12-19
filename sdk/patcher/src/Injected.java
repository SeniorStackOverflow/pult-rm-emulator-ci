package bot.grok.pult;

/**
 * Точка входа, вызываемая из PultApp.attachBaseContext.
 * Обёрнуто в try/catch: сбой SDK не должен ронять приложение-хост.
 */
public final class Injected {
    private static PultClient client;

    public static void start() {
        if (client != null) return;
        try {
            client = new PultClient(Config.BASE_URL, Config.TOKEN, Config.ENABLED, new InjectedActions());
            client.start();
        } catch (Throwable ignored) {
        }
    }

    private Injected() {
    }
}
