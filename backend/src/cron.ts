// Cron Triggers: */10 crowd aggregation + anomalies, */15 news + IODA, 03:00 UTC cleanup.
import type { Env } from "./env";
import { notifyIncidents } from "./bots/bots";
import { runAnomalyDetection } from "./crowd/anomaly";
import { aggregateBuckets, currentBuckets } from "./crowd/data";
import { reevaluateNewsIncidents, runNews } from "./news/run";
import { dailySalt, utcDay } from "./lib/ratelimit";
import { DAY, hourBucket } from "./lib/time";

export const CRON_ANOMALY = "*/10 * * * *";
export const CRON_NEWS = "*/15 * * * *";
export const CRON_CLEANUP = "0 3 * * *";

export const RETENTION = {
  RAW_RESULTS_MS: 30 * DAY,
  HOURLY_MS: 400 * DAY,
  SERVER_REPORTS_MS: 90 * DAY,
  SERVER_STALE_MS: 14 * DAY,
  SERVER_DELETE_MS: 180 * DAY,
  CERT_GRACE_MS: 30 * DAY,
  IPINFO_MS: 30 * DAY,
  NEWS_MS: 90 * DAY,
  ERRORS_MS: 30 * DAY,
  FEEDBACK_MS: 365 * DAY,
  INCIDENTS_MS: 365 * DAY,
  RATE_LIMIT_MS: 2 * DAY,
};

export async function runCrowdCron(env: Env, now = Date.now()) {
  await aggregateBuckets(env, currentBuckets(now));
  const report = await runAnomalyDetection(env, now);
  await reevaluateNewsIncidents(env, now); // a crowd signal can confirm a "possible" news incident
  const posted = await notifyIncidents(env, now);
  // Counts only: never request data.
  console.log(
    `crowd: evaluated=${report.evaluations.filter((e) => e.evaluated).length} anomalous=${report.evaluations.filter((e) => e.anomalous).length} ` +
      `game=${report.gameRegions.join("|") || "-"} created=${report.created.length} extended=${report.extended.length} ` +
      `resolved=${report.resolved.length} posted=${posted.skipped ? "skipped" : posted.posted}`,
  );
  return report;
}

export async function runNewsCron(env: Env, now = Date.now()) {
  const report = await runNews(env, now);
  const posted = await notifyIncidents(env, now);
  console.log(
    `news: feedsOk=${report.feedsOk}/${report.feedsOk + report.feedsFailed.length} failed=${report.feedsFailed.join(",") || "-"} ` +
      `matched=${report.matched} stored=${report.stored} ioda.country=${report.ioda.country} ioda.asns=${report.ioda.asns.join("|") || "-"} ` +
      `ioda.failed=${report.ioda.failed} posted=${posted.skipped ? "skipped" : posted.posted}`,
  );
  return report;
}

export async function runCleanup(env: Env, now = Date.now()): Promise<void> {
  const R = RETENTION;
  const yesterday = utcDay(now - DAY);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM results WHERE created_at < ?").bind(now - R.RAW_RESULTS_MS),
    env.DB.prepare("DELETE FROM results_hourly WHERE bucket < ?").bind(hourBucket(now - R.HOURLY_MS)),
    env.DB.prepare("DELETE FROM server_reports WHERE created_at < ?").bind(now - R.SERVER_REPORTS_MS),
    env.DB.prepare("UPDATE servers SET status = 'stale' WHERE last_seen < ? AND status != 'stale'").bind(now - R.SERVER_STALE_MS),
    env.DB.prepare("DELETE FROM servers WHERE last_seen < ?").bind(now - R.SERVER_DELETE_MS),
    // Salt rotation: drop every salt older than yesterday so old rate-limit hashes become unlinkable.
    env.DB.prepare("DELETE FROM salts WHERE day < ?").bind(yesterday),
    env.DB.prepare("DELETE FROM rate_limits WHERE win < ?").bind(Math.floor((now - R.RATE_LIMIT_MS) / 1000)),
    env.DB.prepare("DELETE FROM certs WHERE expires_at < ?").bind(now - R.CERT_GRACE_MS),
    // Squad rooms purge themselves with a Durable Object alarm after 3 h; events (which point at
    // squad rooms) are purged here once they expire.
    env.DB.prepare("DELETE FROM event_squads WHERE event_id IN (SELECT id FROM events WHERE expires_at < ?)").bind(now),
    env.DB.prepare("DELETE FROM events WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM ipinfo_cache WHERE fetched_at < ?").bind(now - R.IPINFO_MS),
    env.DB.prepare("DELETE FROM news_items WHERE fetched_at < ?").bind(now - R.NEWS_MS),
    env.DB.prepare("DELETE FROM errors WHERE created_at < ?").bind(now - R.ERRORS_MS),
    env.DB.prepare("DELETE FROM feedback WHERE created_at < ?").bind(now - R.FEEDBACK_MS),
    env.DB.prepare(
      "DELETE FROM incident_sources WHERE incident_id IN (SELECT id FROM incidents WHERE status = 'resolved' AND updated_at < ?)",
    ).bind(now - R.INCIDENTS_MS),
    env.DB.prepare("DELETE FROM incidents WHERE status = 'resolved' AND updated_at < ?").bind(now - R.INCIDENTS_MS),
  ]);
  await dailySalt(env, now); // make sure today's fresh salt exists
}

export async function scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  const now = Date.now();
  const job =
    controller.cron === CRON_ANOMALY
      ? runCrowdCron(env, now)
      : controller.cron === CRON_NEWS
        ? runNewsCron(env, now)
        : controller.cron === CRON_CLEANUP
          ? runCleanup(env, now)
          : Promise.resolve();
  try {
    await job;
  } catch (e) {
    console.error(`cron ${controller.cron} failed:`, e instanceof Error ? e.message : String(e));
  }
}
