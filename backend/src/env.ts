import type { SquadRoom } from "./squad/room";

export interface Env {
  DB: D1Database;
  SQUAD: DurableObjectNamespace<SquadRoom>;
  MIN_APP_VERSION: string;
  LATEST_APP_VERSION: string;
  /** Public website origin for squad join links and certificate links ("" = use API URLs). */
  SITE_URL?: string;
  /** Extra hosting ASNs (comma separated) accepted for server reports. */
  HOSTING_ASNS_EXTRA?: string;

  // Optional bot secrets. Missing => bot endpoints 404 and crons skip posting.
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_APP_ID?: string;
  DISCORD_BOT_TOKEN?: string;
  /** Optional: channel that receives incident posts from the Discord bot. */
  DISCORD_CHANNEL_ID?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHANNEL_ID?: string;
}

export const API_VERSION = "1.0.0";
