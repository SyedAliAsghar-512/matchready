//! Local history of checks (SQLite in the app data folder). Nothing here is uploaded.

use mrtypes::{AppError, CheckReport, GamePingReading};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub id: String,
    pub kind: String,
    pub started_at: String,
    pub score: f64,
    pub verdict: String,
    pub isp_brand: String,
}

pub struct History {
    conn: Connection,
}

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::new("history", e.to_string())
}

impl History {
    pub fn open(dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(dir).map_err(db_err)?;
        let conn = Connection::open(dir.join("history.sqlite")).map_err(db_err)?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, AppError> {
        Self::init(Connection::open_in_memory().map_err(db_err)?)
    }

    fn init(conn: Connection) -> Result<Self, AppError> {
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS checks (
               id TEXT PRIMARY KEY,
               kind TEXT NOT NULL,
               started_at TEXT NOT NULL,
               score REAL NOT NULL,
               verdict TEXT NOT NULL,
               isp_brand TEXT,
               json TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS checks_started ON checks(started_at DESC);
             CREATE TABLE IF NOT EXISTS game_readings (
               at TEXT NOT NULL,
               json TEXT NOT NULL
             );",
        )
        .map_err(db_err)?;
        Ok(Self { conn })
    }

    pub fn save(&self, report: &CheckReport) -> Result<(), AppError> {
        let json = serde_json::to_string(report).map_err(db_err)?;
        self.conn
            .execute(
                "INSERT OR REPLACE INTO checks (id, kind, started_at, score, verdict, isp_brand, json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    report.id,
                    report.kind.as_str(),
                    report.started_at,
                    report.score,
                    report.verdict.as_str(),
                    report.isp.as_ref().map(|i| i.brand.clone()),
                    json
                ],
            )
            .map_err(db_err)?;
        Ok(())
    }

    pub fn list(&self, limit: u32) -> Result<Vec<HistoryItem>, AppError> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, kind, started_at, score, verdict, isp_brand FROM checks ORDER BY started_at DESC LIMIT ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![limit.clamp(1, 5000)], |r| {
                Ok(HistoryItem {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    started_at: r.get(2)?,
                    score: r.get(3)?,
                    verdict: r.get(4)?,
                    isp_brand: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn get(&self, id: &str) -> Result<CheckReport, AppError> {
        let json: String = self
            .conn
            .query_row("SELECT json FROM checks WHERE id = ?1", params![id], |r| r.get(0))
            .map_err(|_| AppError::new("not-found", "That check is no longer in your history."))?;
        serde_json::from_str(&json).map_err(db_err)
    }

    pub fn delete(&self, id: &str) -> Result<(), AppError> {
        self.conn.execute("DELETE FROM checks WHERE id = ?1", params![id]).map_err(db_err)?;
        Ok(())
    }

    pub fn clear(&self) -> Result<(), AppError> {
        self.conn.execute_batch("DELETE FROM checks; DELETE FROM game_readings;").map_err(db_err)
    }

    pub fn save_reading(&self, reading: &GamePingReading) -> Result<(), AppError> {
        let json = serde_json::to_string(reading).map_err(db_err)?;
        self.conn
            .execute("INSERT INTO game_readings (at, json) VALUES (?1, ?2)", params![reading.at, json])
            .map_err(db_err)?;
        // keep the latest 200 readings
        self.conn
            .execute("DELETE FROM game_readings WHERE rowid NOT IN (SELECT rowid FROM game_readings ORDER BY at DESC LIMIT 200)", [])
            .map_err(db_err)?;
        Ok(())
    }

    pub fn recent_readings(&self, limit: u32) -> Result<Vec<GamePingReading>, AppError> {
        let mut stmt = self.conn.prepare("SELECT json FROM game_readings ORDER BY at DESC LIMIT ?1").map_err(db_err)?;
        let rows = stmt.query_map(params![limit], |r| r.get::<_, String>(0)).map_err(db_err)?;
        Ok(rows.filter_map(|r| r.ok()).filter_map(|j| serde_json::from_str(&j).ok()).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn sample_report() -> CheckReport {
        let json = include_str!("../tests/fixtures/report.json");
        serde_json::from_str(json).expect("fixture parses")
    }

    #[test]
    fn save_list_get_delete() {
        let h = History::open_in_memory().unwrap();
        let r = sample_report();
        h.save(&r).unwrap();
        let list = h.list(10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, r.id);
        assert_eq!(h.get(&r.id).unwrap().score, r.score);
        h.delete(&r.id).unwrap();
        assert!(h.get(&r.id).is_err());
    }
}
