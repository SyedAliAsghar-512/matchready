#!/usr/bin/env node
// Registers the MatchReady Discord slash commands (/status [region], /incidents).
//
// Run by the owner once (and again whenever the commands change):
//   DISCORD_APP_ID=... DISCORD_BOT_TOKEN=... node scripts/register-discord-commands.mjs
//   DISCORD_APP_ID=... DISCORD_BOT_TOKEN=... node scripts/register-discord-commands.mjs --guild <server id>
// (--guild registers instantly on one server; global commands can take up to an hour.)
//
// Then set the Interactions Endpoint URL in the Discord developer portal to
//   https://matchready-api.<account>.workers.dev/discord/interactions
// The values are read from the environment only and are never written anywhere.

const appId = process.env.DISCORD_APP_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) {
  console.error("Set DISCORD_APP_ID and DISCORD_BOT_TOKEN in the environment first.");
  process.exit(1);
}

const guildIdx = process.argv.indexOf("--guild");
const guild = guildIdx > 0 ? process.argv[guildIdx + 1] : null;
if (guildIdx > 0 && !/^\d{5,25}$/.test(guild ?? "")) {
  console.error("--guild needs a numeric Discord server id");
  process.exit(1);
}

const regions = [
  { name: "Middle East", value: "me" },
  { name: "Asia", value: "asia" },
  { name: "Europe", value: "eu" },
  { name: "KRJP", value: "krjp" },
  { name: "North America", value: "na" },
  { name: "South America", value: "sa" },
  { name: "Africa", value: "af" },
];

const commands = [
  {
    name: "status",
    type: 1,
    description: "Internet status from Pakistan to the game regions right now",
    options: [{ type: 3, name: "region", description: "Game region", required: false, choices: regions }],
  },
  {
    name: "incidents",
    type: 1,
    description: "Current internet incidents in Pakistan (cable cuts, ISP problems)",
  },
];

const base = `https://discord.com/api/v10/applications/${appId}`;
const url = guild ? `${base}/guilds/${guild}/commands` : `${base}/commands`;
const res = await fetch(url, {
  method: "PUT",
  headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(commands),
});
const text = await res.text();
if (!res.ok) {
  console.error(`Discord answered ${res.status}: ${text}`);
  process.exit(1);
}
const registered = JSON.parse(text);
console.log(`Registered ${registered.length} command(s) ${guild ? `on server ${guild}` : "globally"}:`);
for (const c of registered) console.log(`  /${c.name} (id ${c.id})`);
