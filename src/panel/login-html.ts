export const LOGIN_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Вход в Пульт</title>
  <style>
    :root { --bg:#f3efe6; --ink:#1b1914; --muted:#6d675c; --line:#d5ccbb; --accent:#0f6e62; --card:#fffdf8; }
    @media (prefers-color-scheme: dark) {
      :root { --bg:#10141a; --ink:#eef3f8; --muted:#93a0b0; --line:#2c3644; --accent:#3ecfbe; --card:#171d26; }
    }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px 0; font-family: Manrope, Segoe UI, sans-serif; background:var(--bg); color:var(--ink); }
    main { width:min(420px, calc(100vw - 32px)); }
    form { background:var(--card); border:1px solid var(--line); border-radius:20px; padding:24px; }
    h1 { margin:0 0 8px; font-size:28px; letter-spacing:-0.03em; }
    p { margin:0 0 18px; color:var(--muted); }
    label { display:block; margin:10px 0 6px; font-size:14px; }
    input { width:100%; border:1px solid var(--line); border-radius:12px; padding:12px; font:inherit; background:transparent; color:inherit; }
    button { margin-top:14px; width:100%; border:0; border-radius:12px; padding:12px; background:var(--accent); color:#06221e; font:inherit; cursor:pointer; }
    .error { min-height:20px; margin-top:12px; color:#9b2c2c; font-size:14px; }
  </style>
</head>
<body>
  <main>
    <form id="login">
      <h1>Вход в Пульт</h1>
      <p>Вход только для владельца и аккаунтов, которые владелец создал сам. Новые аккаунты с этой страницы не создаются.</p>
      <label for="username">Имя</label>
      <input id="username" name="username" autocomplete="username" value="owner" required />
      <label for="password">Пароль</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">Войти</button>
      <div class="error" id="error"></div>
    </form>
  </main>
  <script>
    document.getElementById("login").addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = document.getElementById("error");
      errorNode.textContent = "";
      const response = await fetch("/api/panel/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pult-panel": "1" },
        credentials: "same-origin",
        body: JSON.stringify({
          username: document.getElementById("username").value,
          password: document.getElementById("password").value
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        errorNode.textContent = data.error || "Не удалось войти";
        return;
      }
      location.href = "/";
    });
  </script>
</body>
</html>`;
