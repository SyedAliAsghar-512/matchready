#!/usr/bin/env node
// Points the Telegram bot's webhook at the Worker, with the secret header the Worker expects.
//
//   TELEGRAM_BOT_TOKEN=... node scripts/register-telegram-webhook.mjs https://matchready-api.<account>.workers.dev
//
// The webhook secret is derived from the bot token (same formula as src/bots/bots.ts), so no
// extra secret has to be stored. The token is read from the environment only.
import { createHash } from "node:crypto";

const token = process.env.TELEGRAM_BOT_TOKEN;
const apiBase = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!token || !/^https:\/\//.test(apiBase)) {
  console.error("Usage: TELEGRAM_BOT_TOKEN=... node scripts/register-telegram-webhook.mjs https://<your worker url>");
  process.exit(1);
}

const secret = createHash("sha256").update(`matchready-telegram-webhook:${token}`).digest("hex").slice(0, 48);
const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url: `${apiBase}/telegram/webhook`,
    secret_token: secret,
    allowed_updates: ["message", "edited_message", "channel_post"],
    drop_pending_updates: true,
  }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.ok) {
  console.error(`Telegram answered ${res.status}: ${JSON.stringify(body)}`);
  process.exit(1);
}
console.log(`Webhook set to ${apiBase}/telegram/webhook`);
