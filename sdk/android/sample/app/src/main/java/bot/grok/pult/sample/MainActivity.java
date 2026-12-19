package bot.grok.pult.sample;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;
import bot.grok.pult.PultActions;
import bot.grok.pult.PultClient;

/**
 * Sample host. CI passes url, token, and consent=true.
 * A production app must show its own consent screen and pass the user's answer.
 */
public class MainActivity extends Activity {
    private PultClient client;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TextView view = new TextView(this);
        setContentView(view);
        String url = getIntent().getStringExtra("url");
        String token = getIntent().getStringExtra("token");
        boolean consent = getIntent().getBooleanExtra("consent", false);
        if (!consent || url == null || token == null) {
            view.setText("Нужно явное согласие и токен устройства.");
            return;
        }
        client = new PultClient(url, token, true, new SampleActions());
        client.start();
        view.setText("Pult SDK запущен после согласия.");
    }

    @Override
    protected void onDestroy() {
        if (client != null) client.stop();
        super.onDestroy();
    }

    static final class SampleActions implements PultActions {
        public PultResult execute(String type, String payloadJson) {
            if ("ping".equals(type)) return PultResult.ok("pong sample");
            if ("list_apps".equals(type)) return PultResult.ok("bot.grok.pult.sample");
            if ("clipboard_get".equals(type)) return new PultResult(0, "", "", "{\"text\":\"\"}");
            return PultResult.fail("sample does not grant " + type);
        }
    }
}
