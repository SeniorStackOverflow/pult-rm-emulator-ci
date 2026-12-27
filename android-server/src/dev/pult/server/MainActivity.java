package dev.pult.server;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.lang.reflect.Method;
import java.util.List;

public final class MainActivity extends Activity {
    private static final int BG = Color.parseColor("#0B1220");
    private static final int CARD = Color.parseColor("#131D2F");
    private static final int BORDER = Color.parseColor("#24324A");
    private static final int INPUT_BG = Color.parseColor("#0E1726");
    private static final int TEXT = Color.parseColor("#E2E8F0");
    private static final int MUTED = Color.parseColor("#94A3B8");
    private static final int ACCENT = Color.parseColor("#2DD4BF");
    private static final int ACCENT_TEXT = Color.parseColor("#082F2E");
    private static final int OK_BG = Color.parseColor("#0E3A2F");
    private static final int OK_TEXT = Color.parseColor("#34D399");
    private static final int WARN_BG = Color.parseColor("#3B2F11");
    private static final int WARN_TEXT = Color.parseColor("#FBBF24");
    private static final int ERR_BG = Color.parseColor("#421A21");
    private static final int ERR_TEXT = Color.parseColor("#FB7185");

    private final Handler handler = new Handler(Looper.getMainLooper());
    private TextView statusPill;
    private TextView tunnelPill;
    private TextView publicUrlView;
    private TextView localUrlView;
    private TextView errorView;
    private TextView logView;
    private EditText portInput;
    private EditText passInput;
    private EditText tunnelTokenInput;
    private EditText customUrlInput;
    private Button toggleBtn;
    private CheckBox bootCheck;
    private CheckBox keepAwakeCheck;
    private CheckBox tunnelCheck;
    private ScrollView logScroll;
    private boolean lastScrolledRunning = false;
    private int lastLogLen = 0;

    private final Runnable refreshTask = new Runnable() {
        @Override
        public void run() {
            updateUi();
            String st = PultServerService.currentState;
            String ts = PultServerService.tunnelState;
            boolean busy = PultServerService.STATE_EXTRACTING.equals(st)
                    || PultServerService.STATE_STARTING.equals(st)
                    || PultServerService.TUNNEL_CONNECTING.equals(ts);
            handler.postDelayed(this, busy ? 1000L : 2500L);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildUi();
        requestNotifPermissionIfNeeded();
        if (PultServerService.STATE_STOPPED.equals(PultServerService.currentState)) {
            PultServerService.start(this);
        }
        updateUi();
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.removeCallbacks(refreshTask);
        handler.post(refreshTask);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refreshTask);
        super.onPause();
    }

    private void requestNotifPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                Method m = Activity.class.getMethod("requestPermissions", String[].class, int.class);
                m.invoke(this, new String[]{"android.permission.POST_NOTIFICATIONS"}, Integer.valueOf(1001));
            } catch (Throwable ignored) {
            }
        }
    }

    private void buildUi() {
        ScrollView rootScroll = new ScrollView(this);
        rootScroll.setBackgroundColor(BG);
        rootScroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        root.setPadding(pad, dp(20), pad, dp(24));

        // Header
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = new TextView(this);
        title.setText("Пульт Сервер");
        title.setTextColor(TEXT);
        title.setTextSize(22f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        header.addView(title, titleLp);

        statusPill = new TextView(this);
        statusPill.setTextSize(12f);
        statusPill.setTypeface(Typeface.DEFAULT_BOLD);
        statusPill.setPadding(dp(12), dp(6), dp(12), dp(6));
        header.addView(statusPill);
        root.addView(header, lpMatchWrap(0, 0, 0, dp(4)));

        TextView subtitle = new TextView(this);
        subtitle.setText("Доступ из любой точки мира · без Termux и root");
        subtitle.setTextColor(MUTED);
        subtitle.setTextSize(13f);
        root.addView(subtitle, lpMatchWrap(0, 0, 0, dp(14)));

        // Connection card
        LinearLayout connCard = makeCard();
        LinearLayout globalRow = new LinearLayout(this);
        globalRow.setOrientation(LinearLayout.HORIZONTAL);
        globalRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView globalLabel = makeSectionLabel("ГЛОБАЛЬНЫЙ ДОСТУП (ИНТЕРНЕТ)");
        globalRow.addView(globalLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        tunnelPill = new TextView(this);
        tunnelPill.setTextSize(11f);
        tunnelPill.setTypeface(Typeface.DEFAULT_BOLD);
        tunnelPill.setPadding(dp(10), dp(4), dp(10), dp(4));
        globalRow.addView(tunnelPill);
        connCard.addView(globalRow, lpMatchWrap(0, 0, 0, dp(6)));

        publicUrlView = new TextView(this);
        publicUrlView.setTextColor(ACCENT);
        publicUrlView.setTextSize(15.5f);
        publicUrlView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        connCard.addView(publicUrlView, lpMatchWrap(0, 0, 0, dp(6)));

        localUrlView = new TextView(this);
        localUrlView.setTextColor(MUTED);
        localUrlView.setTextSize(12f);
        localUrlView.setTypeface(Typeface.MONOSPACE);
        connCard.addView(localUrlView, lpMatchWrap(0, 0, 0, dp(4)));

        TextView loginInfo = new TextView(this);
        loginInfo.setText("Логин: owner");
        loginInfo.setTextColor(TEXT);
        loginInfo.setTextSize(13f);
        connCard.addView(loginInfo, lpMatchWrap(0, dp(2), 0, dp(4)));

        errorView = new TextView(this);
        errorView.setTextColor(ERR_TEXT);
        errorView.setTextSize(12.5f);
        errorView.setVisibility(View.GONE);
        connCard.addView(errorView, lpMatchWrap(0, dp(4), 0, dp(4)));

        // Action row 1: Open panel + Copy global URL
        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        Button openBtn = makeButton("Открыть панель", ACCENT, ACCENT_TEXT);
        openBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String pub = PultServerService.publicUrl;
                int port = ServerPrefs.getPort(MainActivity.this);
                String target = (pub != null && !pub.isEmpty()) ? pub : ("http://127.0.0.1:" + port);
                Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                try {
                    startActivity(view);
                } catch (Throwable err) {
                    toast("Не удалось открыть браузер");
                }
            }
        });
        row1.addView(openBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row1.addView(spaceX(dp(8)));
        Button copyNetBtn = makeButton("Копировать Интернет", BORDER, TEXT);
        copyNetBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String pub = PultServerService.publicUrl;
                copyText(pub != null && !pub.isEmpty() ? "Интернет URL" : "Wi-Fi URL",
                        (pub != null && !pub.isEmpty()) ? pub : lanUrl());
            }
        });
        row1.addView(copyNetBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        connCard.addView(row1, lpMatchWrap(0, dp(10), 0, 0));

        // Action row 2: Stop/Start + Restart + Wi-Fi + Pass
        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        toggleBtn = makeButton("Стоп", BORDER, TEXT);
        toggleBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String st = PultServerService.currentState;
                if (PultServerService.STATE_STOPPED.equals(st) || PultServerService.STATE_ERROR.equals(st)) {
                    PultServerService.start(MainActivity.this);
                } else {
                    PultServerService.stop(MainActivity.this);
                }
                updateUi();
            }
        });
        row2.addView(toggleBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row2.addView(spaceX(dp(6)));
        Button restartBtn = makeButton("Рестарт", BORDER, TEXT);
        restartBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                PultServerService.restart(MainActivity.this);
                toast("Перезапуск сервера…");
                updateUi();
            }
        });
        row2.addView(restartBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row2.addView(spaceX(dp(6)));
        Button copyLanBtn = makeButton("Wi-Fi", BORDER, TEXT);
        copyLanBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                copyText("Wi-Fi URL", lanUrl());
            }
        });
        row2.addView(copyLanBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row2.addView(spaceX(dp(6)));
        Button copyPassBtn = makeButton("Пароль", BORDER, TEXT);
        copyPassBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                copyText("Пароль", ServerPrefs.getPassword(MainActivity.this));
            }
        });
        row2.addView(copyPassBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        connCard.addView(row2, lpMatchWrap(0, dp(8), 0, 0));
        root.addView(connCard, lpMatchWrap(0, 0, 0, dp(12)));

        // Settings card
        LinearLayout cfgCard = makeCard();
        cfgCard.addView(makeSectionLabel("НАСТРОЙКИ СЕРВЕРА"));

        tunnelCheck = new CheckBox(this);
        tunnelCheck.setText("Доступ из интернета (из любой точки мира)");
        tunnelCheck.setTextColor(TEXT);
        tunnelCheck.setTextSize(13.5f);
        tunnelCheck.setChecked(ServerPrefs.isTunnelEnabled(this));
        cfgCard.addView(tunnelCheck, lpMatchWrap(0, dp(6), 0, dp(6)));

        cfgCard.addView(makeFieldLabel("Порт (1024–65535)"), lpMatchWrap(0, dp(2), 0, dp(4)));
        portInput = makeInput(String.valueOf(ServerPrefs.getPort(this)));
        cfgCard.addView(portInput, lpMatchWrap(0, 0, 0, dp(8)));

        cfgCard.addView(makeFieldLabel("Пароль панели (логин: owner)"), lpMatchWrap(0, 0, 0, dp(4)));
        passInput = makeInput(ServerPrefs.getPassword(this));
        cfgCard.addView(passInput, lpMatchWrap(0, 0, 0, dp(8)));

        cfgCard.addView(makeFieldLabel("Токен Cloudflare (опц., для постоянного домена)"), lpMatchWrap(0, 0, 0, dp(4)));
        tunnelTokenInput = makeInput(ServerPrefs.getTunnelToken(this));
        cfgCard.addView(tunnelTokenInput, lpMatchWrap(0, 0, 0, dp(8)));

        cfgCard.addView(makeFieldLabel("Свой HTTPS-адрес (если указан токен)"), lpMatchWrap(0, 0, 0, dp(4)));
        customUrlInput = makeInput(ServerPrefs.getCustomPublicUrl(this));
        cfgCard.addView(customUrlInput, lpMatchWrap(0, 0, 0, dp(8)));

        bootCheck = new CheckBox(this);
        bootCheck.setText("Запускать при включении устройства");
        bootCheck.setTextColor(TEXT);
        bootCheck.setTextSize(13.5f);
        bootCheck.setChecked(ServerPrefs.isAutoStartOnBoot(this));
        cfgCard.addView(bootCheck, lpMatchWrap(0, 0, 0, dp(6)));

        keepAwakeCheck = new CheckBox(this);
        keepAwakeCheck.setText("Не давать CPU засыпать (повышенный расход батареи)");
        keepAwakeCheck.setTextColor(TEXT);
        keepAwakeCheck.setTextSize(13.5f);
        keepAwakeCheck.setChecked(ServerPrefs.isKeepAwakeEnabled(this));
        cfgCard.addView(keepAwakeCheck, lpMatchWrap(0, 0, 0, dp(8)));

        Button saveBtn = makeButton("Сохранить и перезапустить", ACCENT, ACCENT_TEXT);
        saveBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                int port = ServerPrefs.DEFAULT_PORT;
                try {
                    port = Integer.parseInt(portInput.getText().toString().trim());
                } catch (Throwable ignored) {
                }
                if (port < 1024 || port > 65535) {
                    toast("Порт должен быть 1024–65535");
                    return;
                }
                String pass = passInput.getText().toString().trim();
                if (pass.length() < 4) {
                    toast("Пароль минимум 4 символа");
                    return;
                }
                ServerPrefs.setPort(MainActivity.this, port);
                ServerPrefs.setPassword(MainActivity.this, pass);
                ServerPrefs.setTunnelEnabled(MainActivity.this, tunnelCheck.isChecked());
                ServerPrefs.setTunnelToken(MainActivity.this, tunnelTokenInput.getText().toString());
                ServerPrefs.setCustomPublicUrl(MainActivity.this, customUrlInput.getText().toString());
                ServerPrefs.setAutoStartOnBoot(MainActivity.this, bootCheck.isChecked());
                ServerPrefs.setKeepAwakeEnabled(MainActivity.this, keepAwakeCheck.isChecked());
                PultServerService.restart(MainActivity.this);
                toast("Сохранено, перезапуск…");
                updateUi();
            }
        });
        cfgCard.addView(saveBtn, lpMatchWrap(0, 0, 0, 0));
        root.addView(cfgCard, lpMatchWrap(0, 0, 0, dp(12)));

        // Logs card
        LinearLayout logCard = makeCard();
        logCard.addView(makeSectionLabel("ЖУРНАЛ СЕРВЕРА"));

        logScroll = new ScrollView(this);
        logScroll.setBackground(roundRect(INPUT_BG, BORDER, dp(10)));
        logScroll.setPadding(dp(10), dp(10), dp(10), dp(10));

        logView = new TextView(this);
        logView.setTextColor(Color.parseColor("#CBD5E1"));
        logView.setTextSize(11f);
        logView.setTypeface(Typeface.MONOSPACE);
        logScroll.addView(logView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        logCard.addView(logScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(220)));
        root.addView(logCard, lpMatchWrap(0, 0, 0, dp(12)));

        rootScroll.addView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setContentView(rootScroll);
    }

    private void updateUi() {
        String st = PultServerService.currentState;
        int port = PultServerService.activePort > 0 ? PultServerService.activePort : ServerPrefs.getPort(this);

        if (PultServerService.STATE_RUNNING.equals(st)) {
            statusPill.setText("● Работает");
            statusPill.setTextColor(OK_TEXT);
            statusPill.setBackground(roundRect(OK_BG, OK_TEXT, dp(20)));
            toggleBtn.setText("Стоп");
        } else if (PultServerService.STATE_EXTRACTING.equals(st)) {
            statusPill.setText("Распаковка…");
            statusPill.setTextColor(WARN_TEXT);
            statusPill.setBackground(roundRect(WARN_BG, WARN_TEXT, dp(20)));
            toggleBtn.setText("Стоп");
        } else if (PultServerService.STATE_STARTING.equals(st)) {
            statusPill.setText("Запуск…");
            statusPill.setTextColor(WARN_TEXT);
            statusPill.setBackground(roundRect(WARN_BG, WARN_TEXT, dp(20)));
            toggleBtn.setText("Стоп");
        } else if (PultServerService.STATE_ERROR.equals(st)) {
            statusPill.setText("Ошибка");
            statusPill.setTextColor(ERR_TEXT);
            statusPill.setBackground(roundRect(ERR_BG, ERR_TEXT, dp(20)));
            toggleBtn.setText("Старт");
        } else {
            statusPill.setText("Остановлен");
            statusPill.setTextColor(MUTED);
            statusPill.setBackground(roundRect(INPUT_BG, BORDER, dp(20)));
            toggleBtn.setText("Старт");
        }

        String ts = PultServerService.tunnelState;
        String pub = PultServerService.publicUrl;
        if (PultServerService.TUNNEL_ONLINE.equals(ts) && pub != null && !pub.isEmpty()) {
            tunnelPill.setText("● Интернет");
            tunnelPill.setTextColor(OK_TEXT);
            tunnelPill.setBackground(roundRect(OK_BG, OK_TEXT, dp(20)));
            publicUrlView.setText(pub);
            publicUrlView.setTextColor(ACCENT);
        } else if (PultServerService.TUNNEL_ONLINE.equals(ts)) {
            tunnelPill.setText("● Интернет");
            tunnelPill.setTextColor(OK_TEXT);
            tunnelPill.setBackground(roundRect(OK_BG, OK_TEXT, dp(20)));
            publicUrlView.setText("Постоянный туннель подключён");
            publicUrlView.setTextColor(ACCENT);
        } else if (PultServerService.TUNNEL_CONNECTING.equals(ts)) {
            tunnelPill.setText("Туннель…");
            tunnelPill.setTextColor(WARN_TEXT);
            tunnelPill.setBackground(roundRect(WARN_BG, WARN_TEXT, dp(20)));
            publicUrlView.setText("Подключение к Cloudflare…");
            publicUrlView.setTextColor(WARN_TEXT);
        } else if (PultServerService.TUNNEL_ERROR.equals(ts)) {
            tunnelPill.setText("Ошибка");
            tunnelPill.setTextColor(ERR_TEXT);
            tunnelPill.setBackground(roundRect(ERR_BG, ERR_TEXT, dp(20)));
            publicUrlView.setText("Туннель недоступен");
            publicUrlView.setTextColor(ERR_TEXT);
        } else {
            tunnelPill.setText("Выкл");
            tunnelPill.setTextColor(MUTED);
            tunnelPill.setBackground(roundRect(INPUT_BG, BORDER, dp(20)));
            publicUrlView.setText(ServerPrefs.isTunnelEnabled(this) ? "Ожидает старта сервера…" : "Доступ только в Wi-Fi");
            publicUrlView.setTextColor(MUTED);
        }

        localUrlView.setText("Wi-Fi: " + lanUrl() + " · Локально: http://127.0.0.1:" + port);

        String err = PultServerService.lastError;
        String tErr = PultServerService.tunnelError;
        String combinedErr = (err != null && !err.isEmpty()) ? err : (tErr != null ? tErr : "");
        if (!combinedErr.isEmpty()) {
            errorView.setText(combinedErr);
            errorView.setVisibility(View.VISIBLE);
        } else {
            errorView.setVisibility(View.GONE);
        }

        String logs = PultServerService.getLogsText();
        if (logs.length() != lastLogLen || (!lastScrolledRunning && PultServerService.TUNNEL_ONLINE.equals(ts))) {
            lastLogLen = logs.length();
            lastScrolledRunning = PultServerService.TUNNEL_ONLINE.equals(ts);
            logView.setText(logs);
            logScroll.post(new Runnable() {
                @Override
                public void run() {
                    logScroll.fullScroll(View.FOCUS_DOWN);
                }
            });
        }
    }

    private String lanUrl() {
        List<String> urls = PultServerService.activeUrls;
        if (urls != null && !urls.isEmpty()) return urls.get(0);
        int port = ServerPrefs.getPort(this);
        List<String> ips = ServerPrefs.getLanIps();
        return "http://" + ips.get(0) + ":" + port;
    }

    private void copyText(String label, String value) {
        try {
            Object svc = getSystemService(Context.CLIPBOARD_SERVICE);
            if (svc instanceof ClipboardManager) {
                ((ClipboardManager) svc).setPrimaryClip(ClipData.newPlainText(label, value));
                toast("Скопировано: " + label);
            }
        } catch (Throwable ignored) {
        }
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    private LinearLayout makeCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(roundRect(CARD, BORDER, dp(16)));
        int p = dp(14);
        card.setPadding(p, p, p, p);
        return card;
    }

    private TextView makeSectionLabel(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(MUTED);
        tv.setTextSize(11f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        return tv;
    }

    private TextView makeFieldLabel(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(MUTED);
        tv.setTextSize(12f);
        return tv;
    }

    private EditText makeInput(String value) {
        EditText et = new EditText(this);
        et.setText(value);
        et.setTextColor(TEXT);
        et.setTextSize(13.5f);
        et.setSingleLine(true);
        et.setBackground(roundRect(INPUT_BG, BORDER, dp(10)));
        et.setPadding(dp(12), dp(9), dp(12), dp(9));
        return et;
    }

    private Button makeButton(String text, int bgColor, int fgColor) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(fgColor);
        b.setTextSize(12.5f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setBackground(roundRect(bgColor, bgColor == BORDER ? Color.parseColor("#334155") : bgColor, dp(10)));
        b.setPadding(dp(8), dp(9), dp(8), dp(9));
        return b;
    }

    private View spaceX(int widthPx) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(widthPx, 1));
        return v;
    }

    private GradientDrawable roundRect(int fill, int stroke, int radiusPx) {
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(fill);
        gd.setStroke(dp(1), stroke);
        gd.setCornerRadius(radiusPx);
        return gd;
    }

    private LinearLayout.LayoutParams lpMatchWrap(int l, int t, int r, int b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(l, t, r, b);
        return lp;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
