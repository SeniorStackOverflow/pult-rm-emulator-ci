export const LOGIN_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <script>try{var s=localStorage.getItem("color-scheme");if(s==="light"||s==="dark")document.querySelector('meta[name="color-scheme"]').content=s;}catch(e){}</script>
  <title>Вход в Пульт</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --bg-elev: #ffffff;
      --bg-soft: #eceff3;
      --ink: #111827;
      --muted: #4b5563;
      --line: #cbd5e1;
      --line-strong: #94a3b8;
      --accent: #0d6e61;
      --accent-hover: #0a594e;
      --accent-ink: #ffffff;
      --danger: #b91c1c;
      --danger-soft: #fef2f2;
      --shadow: 0 20px 50px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.06);
      --radius: 16px;
      --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0f17;
        --bg-elev: #111827;
        --bg-soft: #1b2434;
        --ink: #f1f5f9;
        --muted: #94a3b8;
        --line: #263244;
        --line-strong: #475569;
        --accent: #2dd4bf;
        --accent-hover: #5eead4;
        --accent-ink: #042f2e;
        --danger: #fca5a5;
        --danger-soft: #31151a;
        --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
      }
    }
    :root:has(> head > meta[name="color-scheme"][content="light"]) {
      color-scheme: light;
      --bg: #f6f7f9;
      --bg-elev: #ffffff;
      --bg-soft: #eceff3;
      --ink: #111827;
      --muted: #4b5563;
      --line: #cbd5e1;
      --line-strong: #94a3b8;
      --accent: #0d6e61;
      --accent-hover: #0a594e;
      --accent-ink: #ffffff;
      --danger: #b91c1c;
      --danger-soft: #fef2f2;
      --shadow: 0 20px 50px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    :root:has(> head > meta[name="color-scheme"][content="dark"]) {
      color-scheme: dark;
      --bg: #0b0f17;
      --bg-elev: #111827;
      --bg-soft: #1b2434;
      --ink: #f1f5f9;
      --muted: #94a3b8;
      --line: #263244;
      --line-strong: #475569;
      --accent: #2dd4bf;
      --accent-hover: #5eead4;
      --accent-ink: #042f2e;
      --danger: #fca5a5;
      --danger-soft: #31151a;
      --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { margin: 0; min-height: 100%; }
    body {
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      font-family: var(--sans);
      background:
        radial-gradient(900px 420px at 15% -10%, color-mix(in oklab, var(--accent) 12%, transparent), transparent 60%),
        radial-gradient(700px 360px at 90% 110%, color-mix(in oklab, var(--accent) 8%, transparent), transparent 60%),
        var(--bg);
      color: var(--ink);
      accent-color: var(--accent);
      -webkit-font-smoothing: antialiased;
    }
    main { width: min(420px, 100%); }
    .card {
      background: var(--bg-elev);
      border: 1px solid var(--line);
      border-radius: 20px;
      padding: 32px 28px;
      box-shadow: var(--shadow);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }
    .brand-mark {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--accent);
      color: var(--accent-ink);
      display: grid;
      place-items: center;
      flex: none;
    }
    h1 {
      margin: 0;
      font-size: 24px;
      line-height: 1.2;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 8px 0 24px;
      color: var(--muted);
      font-size: 14px;
      line-height: 1.5;
    }
    .field {
      margin-bottom: 16px;
    }
    label {
      display: block;
      margin-bottom: 6px;
      font-size: 13px;
      font-weight: 600;
      color: var(--ink);
    }
    .input-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    input {
      width: 100%;
      min-height: 44px;
      border: 1px solid var(--line-strong);
      border-radius: 12px;
      padding: 10px 14px;
      font: inherit;
      font-size: 15px;
      background: var(--bg);
      color: var(--ink);
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    input:hover { border-color: var(--muted); }
    input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-color: var(--accent);
    }
    .pw-input { padding-right: 48px; }
    .pw-toggle {
      position: absolute;
      right: 4px;
      width: 38px;
      height: 38px;
      border: 0;
      border-radius: 9px;
      background: transparent;
      color: var(--muted);
      display: grid;
      place-items: center;
      cursor: pointer;
    }
    .pw-toggle:hover { background: var(--bg-soft); color: var(--ink); }
    .pw-toggle:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .submit-btn {
      margin-top: 8px;
      width: 100%;
      min-height: 46px;
      border: 0;
      border-radius: 12px;
      padding: 12px 16px;
      background: var(--accent);
      color: var(--accent-ink);
      font: inherit;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, transform 80ms ease;
    }
    .submit-btn:hover:not(:disabled) { background: var(--accent-hover); }
    .submit-btn:active:not(:disabled) { transform: translateY(1px); }
    .submit-btn:disabled { opacity: 0.65; cursor: progress; }
    .submit-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 3px;
    }
    .error {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      margin-top: 16px;
      padding: 10px 12px;
      border-radius: 12px;
      border: 1px solid color-mix(in oklab, var(--danger) 40%, transparent);
      background: var(--danger-soft);
      color: var(--danger);
      font-size: 13px;
      line-height: 1.45;
    }
    .error:empty { display: none; }
    .error svg { flex: none; margin-top: 1px; }
    .foot {
      margin-top: 18px;
      text-align: center;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.5;
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; animation: none !important; }
    }
    @media (forced-colors: active) {
      .card, input, .submit-btn, .error { border: 1px solid CanvasText; }
      .brand-mark { border: 1px solid CanvasText; }
    }
  </style>
</head>
<body>
  <main>
    <form id="login" class="card" novalidate>
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18h2"/><path d="M2 10c.5-2 1.5-3.5 3-4.5"/><path d="M22 10c-.5-2-1.5-3.5-3-4.5"/></svg>
        </div>
        <div>
          <h1>Вход в Пульт</h1>
        </div>
      </div>
      <p class="subtitle">Доступ только для владельца и созданных им аккаунтов. Учётные записи на этой странице не регистрируются.</p>
      <div class="field">
        <label for="username">Имя пользователя</label>
        <input id="username" name="username" autocomplete="username" value="owner" required />
      </div>
      <div class="field">
        <label for="password">Пароль</label>
        <div class="input-wrap">
          <input id="password" class="pw-input" name="password" type="password" autocomplete="current-password" required />
          <button type="button" class="pw-toggle" id="pw-toggle" aria-label="Показать пароль" aria-pressed="false">
            <svg id="pw-eye-open" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/></svg>
            <svg id="pw-eye-off" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/></svg>
          </button>
        </div>
      </div>
      <button type="submit" class="submit-btn" id="submit-btn">Войти</button>
      <div class="error" id="error" role="alert" aria-live="polite"></div>
      <p class="foot">Защищённая сессия HttpOnly · SameSite=Lax</p>
    </form>
  </main>
  <script>
    (function () {
      const form = document.getElementById("login");
      const usernameEl = document.getElementById("username");
      const passwordEl = document.getElementById("password");
      const toggleBtn = document.getElementById("pw-toggle");
      const eyeOpen = document.getElementById("pw-eye-open");
      const eyeOff = document.getElementById("pw-eye-off");
      const submitBtn = document.getElementById("submit-btn");
      const errorNode = document.getElementById("error");

      function showError(message) {
        errorNode.textContent = "";
        if (!message) return;
        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("width", "16");
        icon.setAttribute("height", "16");
        icon.setAttribute("viewBox", "0 0 24 24");
        icon.setAttribute("fill", "none");
        icon.setAttribute("stroke", "currentColor");
        icon.setAttribute("stroke-width", "2");
        icon.setAttribute("stroke-linecap", "round");
        icon.setAttribute("stroke-linejoin", "round");
        icon.setAttribute("aria-hidden", "true");
        const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        c.setAttribute("cx", "12"); c.setAttribute("cy", "12"); c.setAttribute("r", "10");
        const l1 = document.createElementNS("http://www.w3.org/2000/svg", "line");
        l1.setAttribute("x1", "12"); l1.setAttribute("x2", "12"); l1.setAttribute("y1", "8"); l1.setAttribute("y2", "12");
        const l2 = document.createElementNS("http://www.w3.org/2000/svg", "line");
        l2.setAttribute("x1", "12"); l2.setAttribute("x2", "12.01"); l2.setAttribute("y1", "16"); l2.setAttribute("y2", "16");
        icon.appendChild(c); icon.appendChild(l1); icon.appendChild(l2);
        const span = document.createElement("span");
        span.textContent = message;
        errorNode.appendChild(icon);
        errorNode.appendChild(span);
      }

      toggleBtn.addEventListener("click", function () {
        const showing = passwordEl.type === "text";
        passwordEl.type = showing ? "password" : "text";
        toggleBtn.setAttribute("aria-pressed", showing ? "false" : "true");
        toggleBtn.setAttribute("aria-label", showing ? "Показать пароль" : "Скрыть пароль");
        if (showing) {
          eyeOpen.removeAttribute("hidden");
          eyeOff.setAttribute("hidden", "");
        } else {
          eyeOpen.setAttribute("hidden", "");
          eyeOff.removeAttribute("hidden");
        }
        passwordEl.focus();
      });

      form.addEventListener("submit", async function (event) {
        event.preventDefault();
        showError("");
        const username = usernameEl.value.trim();
        const password = passwordEl.value;
        if (!username || !password) {
          showError("Введите имя пользователя и пароль.");
          (!username ? usernameEl : passwordEl).focus();
          return;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = "Входим…";
        try {
          const response = await fetch("/api/panel/login", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pult-panel": "1" },
            credentials: "same-origin",
            body: JSON.stringify({ username: username, password: password })
          });
          const data = await response.json().catch(function () { return {}; });
          if (!response.ok) {
            showError(data.error || "Не удалось войти.");
            submitBtn.disabled = false;
            submitBtn.textContent = "Войти";
            return;
          }
          location.href = "/";
        } catch (err) {
          showError("Ошибка сети. Проверьте соединение и попробуйте снова.");
          submitBtn.disabled = false;
          submitBtn.textContent = "Войти";
        }
      });
    })();
  </script>
</body>
</html>`;
