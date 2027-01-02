import http from "node:http";
import { readFile } from "node:fs/promises";

const base = (process.env.PULT_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const password =
  process.env.PULT_PANEL_PASSWORD ||
  process.env.PULT_LOCAL_PANEL_PASSWORD ||
  (await readFile("/tmp/pult-local-panel-password", "utf8").catch(() => "")).trim();

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function raw(pathname, init = {}) {
  return fetch(base + pathname, { redirect: "manual", ...init });
}

async function jsonApi(pathname, cookie, init = {}) {
  const headers = Object.assign({ "x-pult-panel": "1" }, init.headers || {});
  if (cookie) headers.cookie = cookie;
  if (init.body && !(init.body instanceof FormData) && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(base + pathname, { ...init, headers });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { response, data };
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      body = {};
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    await handler({ req, res, url, body, headers: req.headers });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// 1. Unauthenticated checks
for (const [method, pathname] of [
  ["GET", "/api/panel/ai/config"],
  ["PUT", "/api/panel/ai/config"],
  ["POST", "/api/panel/ai/models"],
  ["POST", "/api/panel/devices/dev_missing/ai"],
]) {
  const res = await raw(pathname, {
    method,
    headers: { "x-pult-panel": "1", "content-type": "application/json" },
    body: method === "GET" ? undefined : "{}",
  });
  assert(res.status === 401, `unauth ${method} ${pathname} expected 401, got ${res.status}`);
}

// 2. Owner login & enable simulator
assert(password, "panel password missing");
const ownerLogin = await raw("/api/panel/login", {
  method: "POST",
  headers: { "content-type": "application/json", "x-pult-panel": "1" },
  body: JSON.stringify({ username: "owner", password }),
});
assert(ownerLogin.status === 200, `owner login failed: ${ownerLogin.status}`);
const ownerCookie = (ownerLogin.headers.get("set-cookie") || "").split(";")[0];

const simOn = await jsonApi("/api/panel/simulator", ownerCookie, {
  method: "POST",
  body: JSON.stringify({ enabled: true }),
});
assert(simOn.response.status === 200 && simOn.data.device?.id, "simulator enable failed");
const simId = simOn.data.device.id;

let tmpUserId = "";
let mockOllama;
let mockOpenAi;
let mockGemini;

try {
  // 3. Config CRUD & API key masking
  const secretKey = "sk-secret-test-9999";
  const savedGemini = await jsonApi("/api/panel/ai/config", ownerCookie, {
    method: "PUT",
    body: JSON.stringify({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      model: "gemini-3.8-flash",
      apiKey: secretKey,
    }),
  });
  assert(savedGemini.response.status === 200, `PUT config failed: ${JSON.stringify(savedGemini.data)}`);
  assert(savedGemini.data.hasApiKey === true, "hasApiKey should be true");
  assert(savedGemini.data.apiKeyHint === "••••9999", `unexpected apiKeyHint: ${savedGemini.data.apiKeyHint}`);
  assert(!JSON.stringify(savedGemini.data).includes(secretKey), "raw apiKey leaked in PUT response!");

  const getGemini = await jsonApi("/api/panel/ai/config", ownerCookie);
  assert(getGemini.response.status === 200, "GET config failed");
  assert(getGemini.data.hasApiKey === true && getGemini.data.apiKeyHint === "••••9999", "GET config lost key mask");
  assert(!JSON.stringify(getGemini.data).includes(secretKey), "raw apiKey leaked in GET response!");

  // Empty apiKey preserves existing key
  const keepKey = await jsonApi("/api/panel/ai/config", ownerCookie, {
    method: "PUT",
    body: JSON.stringify({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      model: "gemini-3.7-flash",
      apiKey: "",
    }),
  });
  assert(keepKey.response.status === 200 && keepKey.data.hasApiKey === true && keepKey.data.model === "gemini-3.7-flash", "blank apiKey must preserve existing key");

  // 4. Multi-tenant isolation
  const tmpUserName = `ai_iso_${Date.now().toString(36)}`;
  const tmpUserPass = "ai-iso-password-123";
  const createdUser = await jsonApi("/api/panel/users", ownerCookie, {
    method: "POST",
    body: JSON.stringify({ username: tmpUserName, password: tmpUserPass }),
  });
  assert(createdUser.response.status === 201 && createdUser.data.userId, "temp user creation failed");
  tmpUserId = createdUser.data.userId;

  const userBLogin = await raw("/api/panel/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pult-panel": "1" },
    body: JSON.stringify({ username: tmpUserName, password: tmpUserPass }),
  });
  assert(userBLogin.status === 200, "user B login failed");
  const userBCookie = (userBLogin.headers.get("set-cookie") || "").split(";")[0];

  const userBCfg = await jsonApi("/api/panel/ai/config", userBCookie);
  assert(userBCfg.response.status === 200 && userBCfg.data.hasApiKey === false && userBCfg.data.provider === "builtin", "user B must not see owner AI config or API key");

  const crossRun = await jsonApi(`/api/panel/devices/${simId}/ai`, userBCookie, {
    method: "POST",
    body: JSON.stringify({ goal: "проверь связь" }),
  });
  assert(crossRun.response.status === 404, `user B must get 404 on owner device AI, got ${crossRun.response.status}`);

  // clearApiKey removes saved secret
  const cleared = await jsonApi("/api/panel/ai/config", ownerCookie, {
    method: "PUT",
    body: JSON.stringify({ provider: "builtin", clearApiKey: true }),
  });
  assert(cleared.response.status === 200 && cleared.data.hasApiKey === false && cleared.data.apiKeyHint === "", "clearApiKey failed");

  // 5. SSRF protection
  for (const evilUrl of [
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1",
    "file:///etc/passwd",
  ]) {
    const blocked = await jsonApi("/api/panel/ai/config", ownerCookie, {
      method: "PUT",
      body: JSON.stringify({ provider: "openai_compat", baseUrl: evilUrl, model: "local" }),
    });
    assert(blocked.response.status === 400, `SSRF URL ${evilUrl} must be rejected with 400, got ${blocked.response.status}`);
  }

  // 6. Built-in offline local planner (multi-step autonomous run)
  const builtinMulti = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Открой Telegram, сделай скриншот и покажи файлы в Download",
      maxSteps: 5,
    }),
  });
  assert(builtinMulti.response.status === 200 && builtinMulti.data.ok === true, `builtin multi failed: ${JSON.stringify(builtinMulti.data)}`);
  const stepTypes = (builtinMulti.data.steps || []).map((s) => s.actionType);
  assert(
    stepTypes.join(",") === "launch_app,screenshot,file_list",
    `expected builtin order launch_app,screenshot,file_list, got ${stepTypes.join(",")}`,
  );
  assert(
    builtinMulti.data.steps.every((s) => s.status === "completed"),
    `expected all builtin steps completed: ${JSON.stringify(builtinMulti.data.steps)}`,
  );
  assert(builtinMulti.data.device?.activeApp === "Telegram", `expected simulator activeApp=Telegram, got ${builtinMulti.data.device?.activeApp}`);
  assert(Boolean(builtinMulti.data.device?.screenshotFileId), "expected simulator screenshotFileId to be populated");

  // dryRun must not change activeApp
  const dryRes = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Открой Chrome",
      dryRun: true,
    }),
  });
  assert(dryRes.response.status === 200 && dryRes.data.dryRun === true, "dryRun failed");
  assert(dryRes.data.steps?.[0]?.status === "planned", `expected planned step, got ${dryRes.data.steps?.[0]?.status}`);
  assert(dryRes.data.device?.activeApp === "Telegram", "dryRun must not mutate simulator activeApp");

  // Dangerous command safety gate
  const dangerBlocked = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Удали приложение Chrome",
      allowDangerous: false,
    }),
  });
  assert(dangerBlocked.response.status === 200, "dangerBlocked should return 200 with blocked step");
  assert(dangerBlocked.data.steps?.[0]?.status === "blocked", `expected blocked status, got ${dangerBlocked.data.steps?.[0]?.status}`);

  const dangerAllowed = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Удали приложение Chrome",
      allowDangerous: true,
    }),
  });
  assert(dangerAllowed.response.status === 200, "dangerAllowed failed");
  assert(dangerAllowed.data.steps?.[0]?.actionType === "uninstall_app" && dangerAllowed.data.steps?.[0]?.status === "completed", `expected completed uninstall_app, got ${JSON.stringify(dangerAllowed.data.steps)}`);

  // 7. Live HTTP mock Ollama server (/api/tags + 3-turn /api/chat ReAct loop)
  let ollamaTurns = 0;
  mockOllama = await startMockServer(({ res, url, body }) => {
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "qwen2.5:7b" }, { name: "llama3.2:3b" }] }));
      return;
    }
    if (url.pathname === "/api/chat") {
      const sys = String(body?.messages?.[0]?.content || "");
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      const lastUser = String([...msgs].reverse().find((m) => m?.role === "user")?.content || "");
      if (sys.includes("ИИ-ПРОВЕРЯЮЩИЙ")) {
        res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify({ verified: true, reason: "Камера открыта", fixHint: "" }) } }));
        return;
      }
      if (lastUser.startsWith("САМОПРОВЕРКА ПЕРВОГО ИИ")) {
        res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify({ selfCheck: "Перепроверил сам: Камера открыта", done: true, answer: "Список проверен и Камера открыта через Ollama." }) } }));
        return;
      }
      ollamaTurns += 1;
      let reply;
      if (ollamaTurns === 1) {
        reply = { thought: "Сначала посмотрю список приложений", done: false, action: { type: "list_apps", payload: {} } };
      } else if (ollamaTurns === 2) {
        reply = { thought: "Теперь открою Камеру", done: false, action: { type: "launch_app", payload: { app: "Камера" } } };
      } else {
        reply = { thought: "Готово", done: true, answer: "Список проверен и Камера открыта через Ollama." };
      }
      res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify(reply) } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  const ollamaModels = await jsonApi("/api/panel/ai/models", ownerCookie, {
    method: "POST",
    body: JSON.stringify({ provider: "ollama", baseUrl: mockOllama.url }),
  });
  assert(
    ollamaModels.response.status === 200 && ollamaModels.data.ok === true && ollamaModels.data.models.includes("qwen2.5:7b"),
    `Ollama model discovery failed: ${JSON.stringify(ollamaModels.data)}`,
  );

  const ollamaRun = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Проверь приложения и открой Камеру",
      providerOverride: "ollama",
      baseUrlOverride: mockOllama.url,
      modelOverride: "qwen2.5:7b",
      maxSteps: 5,
    }),
  });
  assert(
    ollamaRun.response.status === 200 &&
      ollamaRun.data.steps?.filter((s) => s.actionType !== "verify" && s.actionType !== "self_check").length === 2 &&
      ollamaRun.data.steps?.some((s) => s.actionType === "self_check" && s.status === "verified") &&
      ollamaRun.data.steps?.some((s) => s.actionType === "verify" && s.status === "verified"),
    `Ollama run failed: ${JSON.stringify(ollamaRun.data)}`,
  );
  assert(ollamaTurns === 3, `expected 3 Ollama turns, got ${ollamaTurns}`);
  assert(ollamaRun.data.device?.activeApp === "Камера", `expected activeApp=Камера after Ollama run, got ${ollamaRun.data.device?.activeApp}`);

  // 8. Live HTTP mock OpenAI-compatible (LM Studio) server with dangerous shell block recovery
  let compatTurns = 0;
  mockOpenAi = await startMockServer(({ res, url }) => {
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "lmstudio-qwen-local" }] }));
      return;
    }
    if (url.pathname === "/v1/chat/completions") {
      compatTurns += 1;
      let reply;
      if (compatTurns === 1) {
        reply = { thought: "Попробую выполнить shell", done: false, action: { type: "shell", payload: { command: "id" } } };
      } else if (compatTurns === 2) {
        reply = { thought: "shell заблокирован, проверю ping", done: false, action: { type: "ping", payload: {} } };
      } else {
        reply = { thought: "Завершаю", done: true, answer: "shell был безопасно заблокирован, связь проверена через ping." };
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  const compatModels = await jsonApi("/api/panel/ai/models", ownerCookie, {
    method: "POST",
    body: JSON.stringify({ provider: "openai_compat", baseUrl: `${mockOpenAi.url}/v1` }),
  });
  assert(compatModels.response.status === 200 && compatModels.data.models.includes("lmstudio-qwen-local"), "LM Studio model discovery failed");

  const compatRun = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({
      goal: "Проверь систему",
      providerOverride: "openai_compat",
      baseUrlOverride: `${mockOpenAi.url}/v1`,
      modelOverride: "lmstudio-qwen-local",
      allowDangerous: false,
      maxSteps: 5,
    }),
  });
  assert(compatRun.response.status === 200, `LM Studio run failed: ${JSON.stringify(compatRun.data)}`);
  assert(compatRun.data.steps?.[0]?.status === "blocked", "shell must be blocked first");
  assert(compatRun.data.steps?.[1]?.actionType === "ping" && compatRun.data.steps?.[1]?.status === "completed", "agent must recover with ping");

  // 9. Live HTTP mock Gemini REST server (verifies x-goog-api-key header, NOT query string)
  let geminiTurns = 0;
  let geminiHeaderSeen = "";
  let geminiQueryHadKey = false;
  mockGemini = await startMockServer(({ res, url, headers }) => {
    res.setHeader("content-type", "application/json");
    if (url.pathname.includes(":generateContent")) {
      geminiTurns += 1;
      geminiHeaderSeen = String(headers["x-goog-api-key"] || "");
      if (url.searchParams.has("key")) geminiQueryHadKey = true;
      const reply =
        geminiTurns === 1
          ? { thought: "Сделаю скриншот через Gemini", done: false, action: { type: "screenshot", payload: { format: "jpeg", quality: 65, maxWidth: 720 } } }
          : { thought: "Готово", done: true, answer: "Скриншот выполнен через облачный Gemini." };
      res.end(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(reply) }] } }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await jsonApi("/api/panel/ai/config", ownerCookie, {
    method: "PUT",
    body: JSON.stringify({
      provider: "gemini",
      baseUrl: mockGemini.url,
      model: "gemini-3.8-flash",
      apiKey: "gm-test-header-key-1234",
    }),
  });
  const geminiRun = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
    method: "POST",
    body: JSON.stringify({ goal: "Сделай скриншот", maxSteps: 4 }),
  });
  assert(geminiRun.response.status === 200 && geminiRun.data.steps?.[0]?.status === "completed", `Gemini run failed: ${JSON.stringify(geminiRun.data)}`);
  assert(geminiHeaderSeen === "gm-test-header-key-1234", `expected x-goog-api-key header, got '${geminiHeaderSeen}'`);
  assert(!geminiQueryHadKey, "Gemini API key must NOT be sent in URL query string!");

  // 10. Groq preset + multi-key automatic rotation & 429 failover
  let groqBadHits = 0;
  let groqGoodHits = 0;
  const mockGroq = await startMockServer(({ res, url, headers }) => {
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/chat/completions") {
      const auth = String(headers.authorization || "");
      if (auth === "Bearer gsk_mock_bad_key_1") {
        groqBadHits += 1;
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { message: "rate_limit_exceeded" } }));
        return;
      }
      if (auth === "Bearer gsk_mock_good_key_2") {
        groqGoodHits += 1;
        const reply =
          groqGoodHits === 1
            ? { thought: "Проверю связь через резервный ключ", done: false, action: { type: "ping", payload: {} } }
            : { thought: "Готово", done: true, answer: "Связь проверена через Groq после авто-фоллбэка ключа." };
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: `<think>hidden reasoning</think>${JSON.stringify(reply)}` } }],
          }),
        );
        return;
      }
      res.statusCode = 401;
      res.end("{}");
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  try {
    const savedGroq = await jsonApi("/api/panel/ai/config", ownerCookie, {
      method: "PUT",
      body: JSON.stringify({
        provider: "groq",
        baseUrl: `${mockGroq.url}/v1`,
        model: "llama-3.3-70b-versatile",
        apiKey: "gsk_mock_bad_key_1\ngsk_mock_good_key_2",
      }),
    });
    assert(savedGroq.response.status === 200 && savedGroq.data.keyCount === 2, `expected keyCount=2, got ${JSON.stringify(savedGroq.data)}`);
    assert(!JSON.stringify(savedGroq.data).includes("gsk_mock_bad_key_1") && !JSON.stringify(savedGroq.data).includes("gsk_mock_good_key_2"), "Groq keys leaked in config response!");

    const groqRun = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
      method: "POST",
      body: JSON.stringify({ goal: "Проверь связь", maxSteps: 4 }),
    });
    assert(groqRun.response.status === 200 && groqRun.data.ok === true, `Groq failover run failed: ${JSON.stringify(groqRun.data)}`);
    assert(groqBadHits >= 1 && groqGoodHits === 2, `expected failover hits (bad>=1, good=2), got bad=${groqBadHits}, good=${groqGoodHits}`);
    assert(groqRun.data.steps?.[0]?.actionType === "ping" && groqRun.data.steps?.[0]?.status === "completed", "Groq failover must complete ping");
    assert(groqRun.data.totalKeys === 2 && groqRun.data.keyIndexUsed === 2, `expected key meta totalKeys=2 used=2, got ${JSON.stringify(groqRun.data)}`);
  } finally {
    await mockGroq.close();
  }

  // 10. Double-Check: First-AI Self-Check ("self_check") + Anti-Repeat Tap Guard + Second Verifier AI ("verify")
  let verifierCalls = 0;
  let selfCheckCalls = 0;
  let execCalls = 0;
  const mockVerifier = await startMockServer(({ res, body }) => {
    const sys = String(body?.messages?.[0]?.content || "");
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = String([...msgs].reverse().find((m) => m?.role === "user")?.content || "");
    res.setHeader("content-type", "application/json");
    let reply;
    if (sys.includes("ИИ-ПРОВЕРЯЮЩИЙ")) {
      verifierCalls += 1;
      reply = verifierCalls === 1
        ? { verified: false, reason: "Открыт Архив чатов вместо обычной переписки", fixHint: "Нажми BACK и открой реальный чат ниже" }
        : { verified: true, reason: "Открыта обычная переписка в Telegram", fixHint: "" };
    } else if (lastUser.startsWith("САМОПРОВЕРКА ПЕРВОГО ИИ")) {
      selfCheckCalls += 1;
      if (selfCheckCalls === 1) {
        reply = {
          thought: "Сам заметил, что ещё в списке чатов",
          selfCheck: "Перепроверил: нужно нажать реальный чат (540, 560)",
          done: false,
          action: { type: "input", payload: { mode: "tap", x: 540, y: 560 } },
        };
      } else {
        reply = {
          selfCheck: "Перепроверил сам: переписка открыта",
          done: true,
          answer: "Реальная переписка открыта.",
        };
      }
    } else {
      execCalls += 1;
      if (execCalls === 1) {
        reply = { thought: "Открываю Telegram", expectedOutcome: "Список чатов Telegram", done: false, action: { type: "launch_app", payload: { app: "org.telegram.messenger" } } };
      } else if (execCalls === 2) {
        reply = { thought: "Думаю, что уже готово", done: true, answer: "Открыто" };
      } else if (execCalls === 3) {
        reply = { thought: "Попробую тапнуть то же место снова", done: false, action: { type: "input", payload: { mode: "tap", x: 540, y: 560 } } };
      } else if (execCalls === 4) {
        reply = { thought: "Анти-повтор сработал, выхожу по BACK", done: false, action: { type: "input", payload: { mode: "keyevent", key: "BACK" } } };
      } else {
        reply = { thought: "Теперь открыта обычная переписка", done: true, answer: "Реальная переписка открыта." };
      }
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
  try {
    await jsonApi("/api/panel/ai/config", ownerCookie, {
      method: "PUT",
      body: JSON.stringify({
        provider: "openai_compat",
        baseUrl: `${mockVerifier.url}/v1`,
        model: "mock-exec-verifier",
        apiKey: "",
      }),
    });
    const vRun = await jsonApi(`/api/panel/devices/${simId}/ai`, ownerCookie, {
      method: "POST",
      body: JSON.stringify({ goal: "Открой любую переписку в Telegram", maxSteps: 10 }),
    });
    assert(vRun.response.status === 200 && vRun.data.ok === true, `verifier run failed: ${JSON.stringify(vRun.data)}`);
    const vSteps = vRun.data.steps || [];
    assert(selfCheckCalls >= 2, `expected >=2 self-check calls, got ${selfCheckCalls}`);
    assert(verifierCalls === 2, `expected 2 verifier calls, got ${verifierCalls}`);
    assert(vSteps.some((s) => s.actionType === "self_check" && s.status === "rejected" && s.payload?.selfCorrected === true), `expected self-corrected self_check step: ${JSON.stringify(vSteps)}`);
    assert(vSteps.some((s) => s.actionType === "self_check" && s.status === "rejected" && s.payload?.reason === "repeat_tap"), `expected anti-repeat self_check step: ${JSON.stringify(vSteps)}`);
    assert(vSteps.some((s) => s.actionType === "self_check" && s.status === "verified"), `expected verified self_check step: ${JSON.stringify(vSteps)}`);
    assert(vSteps.some((s) => s.actionType === "verify" && s.status === "rejected"), `expected rejected verify step: ${JSON.stringify(vSteps)}`);
    assert(vSteps.some((s) => s.actionType === "verify" && s.status === "verified"), `expected verified verify step: ${JSON.stringify(vSteps)}`);
    assert(vSteps.some((s) => s.actionType === "input" && s.payload?.key === "BACK"), "executor must correct itself via BACK after verifier rejection");
  } finally {
    await mockVerifier.close();
  }

  console.log("ai e2e ok (auth, isolation, key masking, SSRF, builtin planner, safety gates, Ollama/LM Studio/Gemini/Groq failover, self-check + anti-repeat + verifier AI)");
} finally {
  if (mockOllama) await mockOllama.close();
  if (mockOpenAi) await mockOpenAi.close();
  if (mockGemini) await mockGemini.close();
  await jsonApi("/api/panel/ai/config", ownerCookie, {
    method: "PUT",
    body: JSON.stringify({ provider: "builtin", clearApiKey: true }),
  }).catch(() => undefined);
  await jsonApi("/api/panel/simulator", ownerCookie, {
    method: "POST",
    body: JSON.stringify({ enabled: false }),
  }).catch(() => undefined);
  if (tmpUserId) {
    await jsonApi("/api/panel/users", ownerCookie, {
      method: "DELETE",
      body: JSON.stringify({ userId: tmpUserId }),
    }).catch(() => undefined);
  }
}
