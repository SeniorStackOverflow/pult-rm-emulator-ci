import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { sql } from "./db";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { assertPublicHttpUrl, fetchPublicUrl, ipBlocked } from "./scenarios";

export type IntegrationSettings = {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  resendKey: string;
  telegramToken: string;
};

type IntegrationRow = {
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_pass_enc: string;
  smtp_from: string;
  resend_key_enc: string;
  telegram_token_enc: string;
};

function cipherKey(): Buffer {
  const material =
    process.env.PULT_SESSION_SECRET ||
    process.env.PULT_PANEL_PASSWORD ||
    process.env.PULT_LOCAL_PANEL_PASSWORD ||
    "pult-scenario-local-key";
  return createHash("sha256").update(`pult-scenario-aes:${material}`, "utf8").digest();
}

function encryptSecret(plain: string): string {
  if (!plain) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

function decryptSecret(encoded: string): string {
  if (!encoded) return "";
  const parts = encoded.split(".");
  if (parts.length !== 3) return "";
  try {
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(), Buffer.from(parts[0], "base64url"));
    decipher.setAuthTag(Buffer.from(parts[1], "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function envSettings(): IntegrationSettings {
  return {
    smtpHost: process.env.SMTP_HOST?.trim() || "",
    smtpPort: Number(process.env.SMTP_PORT || 587) || 587,
    smtpUser: process.env.SMTP_USER?.trim() || "",
    smtpPass: process.env.SMTP_PASS || "",
    smtpFrom: process.env.SMTP_FROM?.trim() || "",
    resendKey: process.env.RESEND_API_KEY?.trim() || "",
    telegramToken: process.env.TELEGRAM_BOT_TOKEN?.trim() || "",
  };
}

export async function loadIntegrations(userId: string): Promise<IntegrationSettings> {
  const env = envSettings();
  const rows = await sql<IntegrationRow>(`select * from scenario_integrations where user_id = $1`, [userId]);
  const row = rows[0];
  if (!row) return env;
  return {
    smtpHost: row.smtp_host || env.smtpHost,
    smtpPort: row.smtp_port || env.smtpPort,
    smtpUser: row.smtp_user || env.smtpUser,
    smtpPass: decryptSecret(row.smtp_pass_enc) || env.smtpPass,
    smtpFrom: row.smtp_from || env.smtpFrom,
    resendKey: decryptSecret(row.resend_key_enc) || env.resendKey,
    telegramToken: decryptSecret(row.telegram_token_enc) || env.telegramToken,
  };
}

export function publicIntegrations(settings: IntegrationSettings) {
  return {
    smtpHost: settings.smtpHost,
    smtpPort: settings.smtpPort,
    smtpUser: settings.smtpUser,
    smtpFrom: settings.smtpFrom,
    smtpConfigured: Boolean(settings.smtpHost && settings.smtpFrom),
    resendConfigured: Boolean(settings.resendKey),
    telegramConfigured: Boolean(settings.telegramToken),
    smtpPassSet: Boolean(settings.smtpPass),
  };
}

export async function saveIntegrations(
  userId: string,
  input: {
    smtpHost?: string;
    smtpPort?: number;
    smtpUser?: string;
    smtpPass?: string;
    smtpFrom?: string;
    resendKey?: string;
    telegramToken?: string;
    clearSmtpPass?: boolean;
    clearResendKey?: boolean;
    clearTelegramToken?: boolean;
  },
): Promise<IntegrationSettings> {
  const current = await loadIntegrations(userId);
  const next: IntegrationSettings = {
    smtpHost: input.smtpHost ?? current.smtpHost,
    smtpPort: input.smtpPort ?? current.smtpPort,
    smtpUser: input.smtpUser ?? current.smtpUser,
    smtpPass: input.clearSmtpPass ? "" : input.smtpPass ? input.smtpPass : current.smtpPass,
    smtpFrom: input.smtpFrom ?? current.smtpFrom,
    resendKey: input.clearResendKey ? "" : input.resendKey ? input.resendKey : current.resendKey,
    telegramToken: input.clearTelegramToken ? "" : input.telegramToken ? input.telegramToken : current.telegramToken,
  };
  await sql(
    `insert into scenario_integrations
      (user_id, smtp_host, smtp_port, smtp_user, smtp_pass_enc, smtp_from, resend_key_enc, telegram_token_enc, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8, now())
     on conflict (user_id) do update set
      smtp_host = excluded.smtp_host,
      smtp_port = excluded.smtp_port,
      smtp_user = excluded.smtp_user,
      smtp_pass_enc = excluded.smtp_pass_enc,
      smtp_from = excluded.smtp_from,
      resend_key_enc = excluded.resend_key_enc,
      telegram_token_enc = excluded.telegram_token_enc,
      updated_at = now()`,
    [
      userId,
      next.smtpHost.slice(0, 180),
      Math.max(1, Math.min(65535, Math.round(next.smtpPort) || 587)),
      next.smtpUser.slice(0, 180),
      encryptSecret(next.smtpPass),
      next.smtpFrom.slice(0, 180),
      encryptSecret(next.resendKey),
      encryptSecret(next.telegramToken),
    ],
  );
  return next;
}

export function emailTransportReady(settings: IntegrationSettings): boolean {
  return Boolean(settings.resendKey || (settings.smtpHost && settings.smtpFrom));
}

export function mockSends(): boolean {
  return process.env.PULT_SCENARIO_MOCK_SEND === "1";
}

function smtpRead(socket: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      fn();
    };
    const timer = setTimeout(() => {
      done(() => reject(new Error("SMTP response timeout")));
    }, 10_000);
    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk);
      if (/^\d{3} [^\r\n]*\r?\n$/m.test(buffer)) {
        done(() => resolve(buffer));
      }
    };
    const onError = (error: Error) => {
      done(() => reject(error));
    };
    const onEnd = () => {
      done(() => {
        if (buffer) resolve(buffer);
        else reject(new Error("SMTP closed connection"));
      });
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
  });
}

async function smtpCommand(socket: NodeJS.ReadWriteStream, line: string): Promise<string> {
  socket.write(`${line}\r\n`);
  const reply = await smtpRead(socket);
  const lines = reply.trim().split(/\r?\n/);
  const last = lines[lines.length - 1] || reply;
  if (!/^[23]/.test(last)) throw new Error("SMTP отклонил команду");
  return reply;
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeMimeSubject(subject: string): string {
  const clean = cleanHeader(subject);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function dotStuff(text: string): string {
  return text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
}

function buildSmtpPayload(
  from: string,
  to: string,
  subject: string,
  body: string,
  screenshotBytes?: Buffer,
): string {
  const safeFrom = cleanHeader(from);
  const safeTo = cleanHeader(to);
  const safeSubject = encodeMimeSubject(subject);
  const headers = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    `MIME-Version: 1.0`,
  ];
  if (screenshotBytes && screenshotBytes.length > 0) {
    const boundary = `pult_${randomBytes(12).toString("hex")}`;
    const b64 = screenshotBytes.toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd();
    return [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=UTF-8`,
      `Content-Transfer-Encoding: 8bit`,
      ``,
      dotStuff(body),
      `--${boundary}`,
      `Content-Type: image/jpeg; name="screenshot.jpg"`,
      `Content-Transfer-Encoding: base64`,
      `Content-Disposition: attachment; filename="screenshot.jpg"`,
      ``,
      b64,
      `--${boundary}--`,
      ``,
      `.`,
      ``,
    ].join("\r\n");
  }
  return [
    ...headers,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    dotStuff(body),
    `.`,
    ``,
  ].join("\r\n");
}

async function sendSmtp(
  settings: IntegrationSettings,
  message: { to: string; subject: string; body: string; screenshotBytes?: Buffer },
): Promise<void> {
  const port = settings.smtpPort || 587;
  const safeFrom = cleanHeader(settings.smtpFrom).replace(/[<>]/g, "");
  const safeTo = cleanHeader(message.to).replace(/[<>]/g, "");
  const socket = await new Promise<NodeJS.ReadWriteStream>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    if (port === 465) {
      const secure = tlsConnect({ host: settings.smtpHost, port, servername: settings.smtpHost }, () => resolve(secure));
      secure.setTimeout(10_000, () => secure.destroy(new Error("SMTP timeout")));
      secure.once("error", onError);
      return;
    }
    const plain = netConnect({ host: settings.smtpHost, port }, () => resolve(plain));
    plain.setTimeout(10_000, () => plain.destroy(new Error("SMTP timeout")));
    plain.once("error", onError);
  });
  let activeSocket: NodeJS.ReadWriteStream = socket;
  try {
    await smtpRead(socket);
    await smtpCommand(socket, "EHLO pult");
    if (port !== 465) {
      await smtpCommand(socket, "STARTTLS");
      activeSocket = await new Promise<NodeJS.ReadWriteStream>((resolve, reject) => {
        const secure = tlsConnect({ socket: socket as never, servername: settings.smtpHost }, () => resolve(secure));
        secure.setTimeout(10_000, () => secure.destroy(new Error("SMTP timeout")));
        secure.once("error", reject);
      });
      await smtpCommand(activeSocket, "EHLO pult");
    }
    if (settings.smtpUser) {
      await smtpCommand(activeSocket, "AUTH LOGIN");
      await smtpCommand(activeSocket, Buffer.from(settings.smtpUser).toString("base64"));
      await smtpCommand(activeSocket, Buffer.from(settings.smtpPass).toString("base64"));
    }
    await smtpCommand(activeSocket, `MAIL FROM:<${safeFrom}>`);
    await smtpCommand(activeSocket, `RCPT TO:<${safeTo}>`);
    await smtpCommand(activeSocket, "DATA");
    activeSocket.write(buildSmtpPayload(safeFrom, safeTo, message.subject, message.body, message.screenshotBytes));
    const done = await smtpRead(activeSocket);
    if (!/^2/.test(done.trim().split(/\r?\n/).pop() || "")) throw new Error("SMTP не принял письмо");
    activeSocket.write("QUIT\r\n");
  } finally {
    activeSocket.end();
    if (activeSocket !== socket) socket.end();
  }
}

export async function deliverEmail(
  settings: IntegrationSettings,
  message: { to: string; subject: string; body: string; screenshotNote?: string; screenshotBytes?: Buffer },
): Promise<string> {
  const body = message.screenshotNote ? `${message.body}\n\n${message.screenshotNote}` : message.body;
  if (settings.resendKey) {
    const payload: Record<string, unknown> = {
      from: settings.smtpFrom || "pult@localhost",
      to: [cleanHeader(message.to)],
      subject: cleanHeader(message.subject),
      text: body,
    };
    if (message.screenshotBytes && message.screenshotBytes.length > 0) {
      payload.attachments = [
        { filename: "screenshot.jpg", content: message.screenshotBytes.toString("base64") },
      ];
    }
    const result = await fetchPublicUrl("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${settings.resendKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (result.status < 200 || result.status >= 300) throw new Error(`Resend HTTP ${result.status}`);
    return "email sent via Resend";
  }
  if (!settings.smtpHost || !settings.smtpFrom) {
    throw new Error("Настройте SMTP или Resend API в настройках панели");
  }
  await assertSmtpHost(settings.smtpHost);
  await sendSmtp(settings, {
    to: message.to,
    subject: message.subject,
    body,
    screenshotBytes: message.screenshotBytes,
  });
  return "email sent via SMTP";
}

async function assertSmtpHost(host: string): Promise<void> {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!clean || clean.includes("/") || clean.includes(" ") || clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean === "metadata.google.internal") {
    throw new Error("Адрес SMTP недоступен");
  }
  const addresses = isIP(clean) ? [clean] : (await lookup(clean, { all: true })).map((item) => item.address);
  if (!addresses.length || addresses.some((address) => ipBlocked(address))) {
    throw new Error("Адрес SMTP недоступен");
  }
}

export function assertTelegramToken(token: string): string {
  const clean = token.trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(clean)) throw new Error("Некорректный токен Telegram");
  return clean;
}

export async function deliverTelegram(token: string, chatId: string, text: string, photo?: Buffer): Promise<string> {
  const safeToken = assertTelegramToken(token);
  const base = `https://api.telegram.org/bot${safeToken}`;
  if (photo?.length) {
    await assertPublicHttpUrl(`${base}/sendPhoto`);
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set("caption", text.slice(0, 1000));
    form.set("photo", new Blob([new Uint8Array(photo)]), "screenshot.jpg");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`${base}/sendPhoto`, { method: "POST", body: form, redirect: "error", signal: controller.signal });
      const reply = (await response.text()).slice(0, 500);
      if (!response.ok) throw new Error(`Telegram HTTP ${response.status}`);
      return reply;
    } finally {
      clearTimeout(timer);
    }
  }
  const result = await fetchPublicUrl(`${base}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 3500) }),
  });
  if (result.status < 200 || result.status >= 300) throw new Error(`Telegram HTTP ${result.status}`);
  return "telegram sent";
}

export async function assertChatWebhookUrl(provider: string, raw: string): Promise<URL> {
  const url = await assertPublicHttpUrl(raw);
  if (url.protocol !== "https:") throw new Error("Разрешены только https webhook");
  const host = url.hostname.toLowerCase();
  if (provider === "discord") {
    if (host !== "discord.com" && host !== "discordapp.com") throw new Error("Нужен webhook Discord");
    if (!url.pathname.startsWith("/api/webhooks/")) throw new Error("Нужен webhook Discord");
    return url;
  }
  if (provider === "slack") {
    if (host !== "hooks.slack.com") throw new Error("Нужен webhook Slack");
    return url;
  }
  return url;
}

export async function deliverChatWebhook(provider: string, webhookUrl: string, text: string, title: string): Promise<string> {
  const url = await assertChatWebhookUrl(provider, webhookUrl);
  const body = provider === "slack"
    ? { text: title ? `${title}\n${text}` : text }
    : { content: title ? `**${title}**\n${text}` : text };
  const result = await fetchPublicUrl(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
  return `${provider} sent`;
}
