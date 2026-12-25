package dev.pult.sdk;

/**
 * JVM stand-in for an app that embedded PultClient.
 * Used by the local E2E suite. A real emulator run installs the sample app.
 */
public final class PultSdkMain {
    public static void main(String[] args) throws Exception {
        String url = arg(args, "--url", System.getenv("PULT_URL"));
        String token = arg(args, "--token", System.getenv("PULT_TOKEN"));
        boolean consent = "true".equals(arg(args, "--consent", "false"));
        final int api = Integer.parseInt(arg(args, "--api", System.getenv().getOrDefault("PULT_ANDROID_API", "35")));
        if (!consent) {
            try {
                new PultClient(url, token, false, new DemoActions(api)).start();
                System.err.println("consent gate failed");
                System.exit(1);
            } catch (IllegalStateException expected) {
                System.out.println("consent required");
            }
            return;
        }
        PultClient client = new PultClient(url, token, true, new DemoActions(api));
        client.setActiveAppProvider(() -> "com.harness.sdk");
        client.heartbeat();
        client.start();
        Thread.sleep(Long.parseLong(arg(args, "--ms", "600000")));
        client.stop();
    }

    private static String arg(String[] args, String name, String fallback) {
        for (int i = 0; i < args.length - 1; i++) {
            if (name.equals(args[i])) return args[i + 1];
        }
        return fallback == null ? "" : fallback;
    }

    static final class DemoActions implements PultActions {
        private final int api;
        private String clipboard = "";

        DemoActions(int api) {
            this.api = api;
        }

        public PultResult execute(String type, String payloadJson) {
            if ("ping".equals(type)) return PultResult.ok("pong sdk api " + api);
            if ("list_apps".equals(type)) return PultResult.ok("com.harness.sdk");
            if ("launch_app".equals(type) || "terminate_app".equals(type) || "open_url".equals(type)) {
                return PultResult.ok(type + " api " + api);
            }
            if ("clipboard_get".equals(type)) {
                // Android 10+ returns an empty clipboard to an app that is not focused.
                String text = api >= 29 ? "" : clipboard;
                return new PultResult(0, text, "", "{\"text\":\"" + PultClient.escape(text) + "\"}");
            }
            if ("clipboard_set".equals(type)) {
                clipboard = PultClient.jsonString(payloadJson == null ? "{}" : payloadJson, "text");
                return PultResult.ok("clipboard updated");
            }
            if ("sms_list".equals(type)) {
                if (api >= 34) return PultResult.fail("SMS permission denied on API " + api);
                return PultResult.ok("(нет SMS)");
            }
            if ("screenshot".equals(type)) return PultResult.fail("screenshot requires MediaProjection consent");
            if ("shell".equals(type)) return PultResult.fail("SDK apps cannot run arbitrary shell");
            if ("file_list".equals(type)) {
                if (api >= 30) return PultResult.ok("app-specific files only");
                return PultResult.ok("/sdcard");
            }
            return PultResult.fail("unsupported " + type);
        }
    }
}
