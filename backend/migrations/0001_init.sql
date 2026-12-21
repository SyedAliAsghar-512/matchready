-- MatchReady backend schema (D1 / SQLite).
-- Privacy: no table stores a client IP. Install ids are stored as sha256 hashes.
-- Times are integer epoch milliseconds unless the column name says otherwise.

-- Community game-server list ----------------------------------------------------------------
CREATE TABLE servers (
  ip          TEXT PRIMARY KEY,          -- game server IP (a data-centre address, not a client)
  region_id   TEXT NOT NULL,             -- majority vote of reports
  kind        TEXT NOT NULL,             -- 'match' | 'region-test' (majority vote)
  mode        TEXT NOT NULL DEFAULT 'unknown',
  owner       TEXT,
  asn         INTEGER,
  city        TEXT,
  country     TEXT,
  reporters   INTEGER NOT NULL DEFAULT 0, -- distinct install ids
  reports     INTEGER NOT NULL DEFAULT 0,
  verified    INTEGER NOT NULL DEFAULT 0, -- 1 once reporters >= 3
  status      TEXT NOT NULL DEFAULT 'new',
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL
);
CREATE INDEX idx_servers_region ON servers (region_id, verified DESC, reporters DESC);
CREATE INDEX idx_servers_last_seen ON servers (last_seen);

CREATE TABLE server_reports (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  server_ip      TEXT NOT NULL,
  install_hash   TEXT NOT NULL,
  hour_bucket    INTEGER NOT NULL,        -- floor(created_at / 1 h): one report per install+ip per hour
  region_id      TEXT NOT NULL,
  kind           TEXT NOT NULL,
  mode           TEXT NOT NULL,
  isp_asn        INTEGER,
  isp_id         TEXT,
  city           TEXT,
  setup          TEXT NOT NULL,
  game_ms        REAL,
  measured_ms    REAL,
  rtt_capture_ms REAL,
  client_at      TEXT,
  created_at     INTEGER NOT NULL,
  UNIQUE (install_hash, server_ip, hour_bucket)
);
CREATE INDEX idx_reports_server ON server_reports (server_ip, region_id);
CREATE INDEX idx_reports_created ON server_reports (created_at);

-- Crowd results -------------------------------------------------------------------------------
-- Raw rows (one per region of a ResultSummary), kept 30 days.
CREATE TABLE results (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  install_hash TEXT NOT NULL,
  created_at   INTEGER NOT NULL,          -- server receive time
  bucket       INTEGER NOT NULL,          -- floor(created_at / 1 h)
  local_hour   INTEGER NOT NULL,          -- client's local hour 0..23
  weekday      INTEGER NOT NULL,          -- client's local weekday 0..6
  kind         TEXT NOT NULL,
  isp_id       TEXT NOT NULL DEFAULT '',  -- '' = unknown (keeps aggregate keys non-NULL)
  isp_asn      INTEGER NOT NULL DEFAULT 0,
  city         TEXT NOT NULL DEFAULT '',
  region_id    TEXT NOT NULL,
  median_ms    REAL NOT NULL,
  jitter_ms    REAL,
  loss_pct     REAL,
  source       TEXT NOT NULL,
  bufferbloat  TEXT,
  score        INTEGER,
  wired        INTEGER NOT NULL DEFAULT 0,
  app_version  TEXT
);
CREATE INDEX idx_results_bucket ON results (bucket);
CREATE INDEX idx_results_created ON results (created_at, region_id);
CREATE INDEX idx_results_install ON results (install_hash);

-- Hourly aggregates (kept long term). hist / jitter_hist are sparse JSON histograms.
CREATE TABLE results_hourly (
  bucket      INTEGER NOT NULL,
  local_hour  INTEGER NOT NULL,
  region_id   TEXT NOT NULL,
  isp_id      TEXT NOT NULL,
  isp_asn     INTEGER NOT NULL,
  city        TEXT NOT NULL,
  n           INTEGER NOT NULL,
  installs    INTEGER NOT NULL,
  sum_ms      REAL NOT NULL,
  median_ms   REAL,
  hist        TEXT NOT NULL,
  jitter_n    INTEGER NOT NULL DEFAULT 0,
  jitter_hist TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (bucket, local_hour, region_id, isp_id, isp_asn, city)
);
CREATE INDEX idx_hourly_region ON results_hourly (region_id, bucket);
CREATE INDEX idx_hourly_isp ON results_hourly (isp_id, region_id, bucket);
CREATE INDEX idx_hourly_asn ON results_hourly (isp_asn, region_id, bucket);
CREATE INDEX idx_hourly_city ON results_hourly (city, region_id, bucket);

-- Incidents -----------------------------------------------------------------------------------
CREATE TABLE incidents (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,          -- cable | isp | game | national | other
  status          TEXT NOT NULL,          -- active | possible | resolved
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  isps            TEXT NOT NULL DEFAULT '[]',
  regions         TEXT NOT NULL DEFAULT '[]',
  started_at      TEXT NOT NULL,          -- ISO-8601
  resolved_at     TEXT,                   -- ISO-8601
  added_ms        INTEGER,
  origin          TEXT NOT NULL DEFAULT 'manual', -- crowd | news | ioda | manual
  topic           TEXT,                   -- dedupe key, e.g. 'isp:ptcl:me', 'game:me', 'news'
  last_signal_at  INTEGER,
  normal_since    INTEGER,
  updated_at      INTEGER NOT NULL,
  notified_status TEXT                    -- last status posted to Telegram / Discord
);
CREATE INDEX idx_incidents_status ON incidents (status, started_at);
CREATE INDEX idx_incidents_topic ON incidents (topic, status);
CREATE INDEX idx_incidents_resolved ON incidents (resolved_at);
CREATE INDEX idx_incidents_updated ON incidents (updated_at);

CREATE TABLE incident_sources (
  incident_id  TEXT NOT NULL,
  title        TEXT NOT NULL,
  url          TEXT NOT NULL,
  publisher    TEXT NOT NULL,
  published_at INTEGER,
  added_at     INTEGER NOT NULL,
  PRIMARY KEY (incident_id, url)
);

-- Headline + link + publisher only (never article text).
CREATE TABLE news_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  link         TEXT NOT NULL UNIQUE,
  title_key    TEXT NOT NULL,
  title        TEXT NOT NULL,
  publisher    TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  fetched_at   INTEGER NOT NULL,
  topic        TEXT NOT NULL,
  keywords     TEXT NOT NULL,
  incident_id  TEXT
);
CREATE INDEX idx_news_title_key ON news_items (title_key);
CREATE INDEX idx_news_fetched ON news_items (fetched_at);

-- IP owner lookups (RIPEstat + RIPE IPmap), cached 7 days ------------------------------------
CREATE TABLE ipinfo_cache (
  ip         TEXT PRIMARY KEY,
  asn        INTEGER,
  as_name    TEXT,
  city       TEXT,
  country    TEXT,
  owner      TEXT,
  prefix     TEXT,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX idx_ipinfo_fetched ON ipinfo_cache (fetched_at);

-- Rate limiting: key = '<bucket>:' || sha256(ip + daily salt). Never a raw IP. -----------------
CREATE TABLE rate_limits (
  key   TEXT NOT NULL,
  win   INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, win)
);
CREATE INDEX idx_rate_limits_win ON rate_limits (win);

CREATE TABLE salts (
  day        TEXT PRIMARY KEY,            -- UTC date YYYY-MM-DD
  salt       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Certificates & organizer events ---------------------------------------------------------------
CREATE TABLE certs (
  id           TEXT PRIMARY KEY,
  install_hash TEXT NOT NULL,
  summary      TEXT NOT NULL,
  issued_at    INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX idx_certs_expires ON certs (expires_at);
CREATE INDEX idx_certs_install ON certs (install_hash);

CREATE TABLE events (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  admin_hash TEXT NOT NULL,               -- sha256 of the admin code
  join_code  TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_events_expires ON events (expires_at);

CREATE TABLE event_squads (
  event_id   TEXT NOT NULL,
  squad_code TEXT NOT NULL,
  team_name  TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (event_id, squad_code)
);

-- Opt-in reports ---------------------------------------------------------------------------------
CREATE TABLE feedback (
  id           TEXT PRIMARY KEY,
  install_hash TEXT,
  app_version  TEXT,
  os           TEXT,
  message      TEXT NOT NULL,
  email        TEXT,
  diagnostics  TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_feedback_created ON feedback (created_at);

CREATE TABLE errors (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  install_hash TEXT NOT NULL,
  app_version  TEXT NOT NULL,
  os           TEXT NOT NULL,
  code         TEXT NOT NULL,
  message      TEXT NOT NULL,
  context      TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_errors_created ON errors (created_at);
CREATE INDEX idx_errors_install ON errors (install_hash);
