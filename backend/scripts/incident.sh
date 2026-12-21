#!/usr/bin/env bash
# MatchReady incident tool for the owner. Talks to D1 through wrangler (there is deliberately
# no admin key or admin endpoint in the Worker).
#
#   scripts/incident.sh list
#   scripts/incident.sh add <kind> <status> "<title>" "<detail>" [isps] [regions] [addedMs]
#       kind:    cable | isp | game | national | other
#       status:  active | possible
#       isps:    comma list of isp ids from shared/config/isps.json, e.g. ptcl,stormfiber ("" = all)
#       regions: comma list of me,asia,eu,krjp,na,sa,af ("" = all)
#   scripts/incident.sh source <id> "<headline>" "<url>" "<publisher>"
#   scripts/incident.sh resolve <id>
#
# Runs against the production database (--remote). Set LOCAL=1 to use the local dev database.
# Manual incidents are never auto-resolved by the crons; resolve them with this script.
set -euo pipefail
cd "$(dirname "$0")/.."

TARGET="--remote"
if [[ "${LOCAL:-}" == "1" ]]; then TARGET="--local"; fi

die() { echo "error: $*" >&2; exit 1; }
sql() { printf "%s" "$1" | sed "s/'/''/g"; }        # escape a value for a '...' SQL literal
run() { npx wrangler d1 execute matchready "$TARGET" --command "$1"; }

json_list() { # "a,b" -> ["a","b"], every item must match the given pattern
  local csv="$1" pattern="$2" out="" item
  local -a items=()
  IFS=',' read -r -a items <<< "$csv" || true
  for item in "${items[@]+"${items[@]}"}"; do
    item="$(echo "$item" | tr -d '[:space:]')"
    [[ -z "$item" ]] && continue
    [[ "$item" =~ $pattern ]] || die "bad list item: $item"
    out="${out:+$out,}\"$item\""
  done
  echo "[$out]"
}

NOW_ISO="strftime('%Y-%m-%dT%H:%M:%fZ','now')"
NOW_MS="CAST(strftime('%s','now') AS INTEGER) * 1000"

cmd="${1:-}"
case "$cmd" in
  list)
    run "SELECT id, kind, status, title, started_at, resolved_at, origin FROM incidents
         WHERE status != 'resolved' OR resolved_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
         ORDER BY started_at DESC LIMIT 50;"
    ;;
  add)
    [[ $# -ge 5 ]] || die "usage: incident.sh add <kind> <status> \"<title>\" \"<detail>\" [isps] [regions] [addedMs]"
    kind="$2"; status="$3"; title="$4"; detail="$5"
    isps="$(json_list "${6:-}" '^[a-z0-9-]+$')"
    regions="$(json_list "${7:-}" '^(me|asia|eu|krjp|na|sa|af)$')"
    added="${8:-NULL}"
    [[ "$kind" =~ ^(cable|isp|game|national|other)$ ]] || die "kind must be cable|isp|game|national|other"
    [[ "$status" =~ ^(active|possible)$ ]] || die "status must be active|possible"
    [[ "$added" == "NULL" || "$added" =~ ^[0-9]{1,4}$ ]] || die "addedMs must be a number"
    [[ ${#title} -le 200 && -n "$title" ]] || die "title must be 1-200 characters"
    run "INSERT INTO incidents (id, kind, status, title, detail, isps, regions, started_at, added_ms, origin, topic,
           last_signal_at, updated_at)
         VALUES (lower(hex(randomblob(6))), '$kind', '$status', '$(sql "$title")', '$(sql "$detail")', '$isps', '$regions',
           $NOW_ISO, $added, 'manual', 'manual', $NOW_MS, $NOW_MS);
         SELECT id, kind, status, title FROM incidents WHERE origin = 'manual' ORDER BY updated_at DESC LIMIT 1;"
    ;;
  source)
    [[ $# -eq 5 ]] || die "usage: incident.sh source <id> \"<headline>\" \"<url>\" \"<publisher>\""
    id="$2"; [[ "$id" =~ ^[a-z0-9]{6,32}$ ]] || die "bad id"
    [[ "$4" =~ ^https?:// ]] || die "url must start with http(s)://"
    run "INSERT OR IGNORE INTO incident_sources (incident_id, title, url, publisher, published_at, added_at)
         VALUES ('$id', '$(sql "$3")', '$(sql "$4")', '$(sql "$5")', NULL, $NOW_MS);
         UPDATE incidents SET updated_at = $NOW_MS WHERE id = '$id';"
    ;;
  resolve)
    [[ $# -eq 2 ]] || die "usage: incident.sh resolve <id>"
    id="$2"; [[ "$id" =~ ^[a-z0-9]{6,32}$ ]] || die "bad id"
    run "UPDATE incidents SET status = 'resolved', resolved_at = $NOW_ISO, updated_at = $NOW_MS
         WHERE id = '$id' AND status != 'resolved';
         SELECT id, status, resolved_at FROM incidents WHERE id = '$id';"
    ;;
  *)
    sed -n '2,17p' "$0"
    exit 1
    ;;
esac
