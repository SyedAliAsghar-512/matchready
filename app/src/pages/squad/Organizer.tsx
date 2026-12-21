import { useEffect, useState } from 'react';
import { Award, BadgeCheck, CalendarPlus, Plus, RefreshCw } from 'lucide-react';
import type { CheckReport } from '../../lib/types';
import type { CertCreated, EventBoard, EventCreated } from '../../lib/extra-types';
import { api, errorMessage } from '../../lib/api';
import { backend } from '../../lib/backend';
import { useApp, useCheck, toast } from '../../lib/store';
import { REGION_NAME } from '../../lib/config';
import { VERDICT_TEXT, dateTime, ms, scoreLevel, verdictLevel } from '../../lib/format';
import { QrBox } from '../../components/QrBox';
import { Empty, Field, IC, Spinner, Status } from '../../components/ui';
import { Logo } from '../../components/shell/Shell';

export function Certificate() {
  const settings = useApp((s) => s.settings)!;
  const current = useCheck((s) => s.report);
  const [report, setReport] = useState<CheckReport | null>(current);
  const [cert, setCert] = useState<CertCreated | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!report) api.historyList(1).then((l) => l[0] && api.historyGet(l[0].id).then(setReport)).catch(() => undefined);
  }, [report]);
  if (!report) return <Empty title="Run a check first" action={<button className="btn primary" onClick={() => useCheck.getState().start('full')}>Run Full check</button>}>A certificate is issued from a Full or Deep check taken in the last hour.</Empty>;
  const region = report.regions.find((r) => r.regionId === settings.gameRegion) ?? report.regions[0];
  const summary = {
    score: report.score, verdict: report.verdict, isp: report.isp?.brand, city: settings.city, wired: report.link.kind === 'ethernet',
    region: region?.regionId, regionMs: region?.calibratedMs ?? region?.estimate?.medianMs, jitterMs: report.internet?.jitterMs, lossPct: report.internet?.lossPct, at: report.finishedAt,
  };
  const issue = async () => {
    setBusy(true);
    try {
      setCert(await backend.cert(settings.installId, summary));
    } catch (e) {
      toast(`Could not issue: ${errorMessage(e)}`, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
      <div className="stack s-12">
        <h3>Tournament connection certificate</h3>
        <p className="muted">Organisers can ask players to prove their connection before a match. The certificate is stored on our server and can be checked with its link, so it cannot be edited. It is valid for 7 days.</p>
        <ul className="stack s-4 muted small" style={{ listStyle: 'none' }}>
          <li>Includes: score, verdict, ISP, city, wired or not, region ping, jitter, loss, time.</li>
          <li>Never includes: IP addresses, network names, your name.</li>
        </ul>
        <div>{!cert && <button className="btn primary" disabled={busy} onClick={issue}>{busy ? <Spinner /> : <Award {...IC} />} Issue certificate from this check</button>}</div>
        <p className="dim small">Using: {report.kind} check, {dateTime(report.finishedAt)}.</p>
      </div>
      <div className="cert">
        <div className="row between">
          <span className="row gap-8"><Logo size={16} /><strong>MatchReady certificate</strong></span>
          {cert ? <span className="tag good"><BadgeCheck size={12} strokeWidth={1.75} /> Verified</span> : <span className="tag">Preview</span>}
        </div>
        <div className="cert-score">
          <span className={`big-num num c-${scoreLevel(report.score)}`} style={{ fontSize: 48 }}>{report.score}</span>
          <div className="stack s-4">
            <Status level={verdictLevel(report.verdict)}>{VERDICT_TEXT[report.verdict]}</Status>
            <span className="muted small">{report.isp?.brand} · {settings.city ?? '–'} · {report.link.kind === 'ethernet' ? 'Wired' : 'Wi-Fi'}</span>
          </div>
        </div>
        <dl className="kv">
          <dt>{region ? REGION_NAME[region.regionId] : 'Region'}</dt><dd>{ms(summary.regionMs)} ms</dd>
          <dt>Jitter</dt><dd>{ms(summary.jitterMs)} ms</dd>
          <dt>Packet loss</dt><dd>{summary.lossPct ?? 0}%</dd>
          <dt>Measured</dt><dd>{dateTime(report.finishedAt)}</dd>
          {cert && <><dt>Valid until</dt><dd>{dateTime(cert.expiresAt)}</dd><dt>ID</dt><dd className="mono">{cert.id}</dd></>}
        </dl>
        {cert && <QrBox url={cert.url} caption="Organisers scan or open this link to check it." size={96} />}
      </div>
    </div>
  );
}

export function Organizer() {
  const [name, setName] = useState('');
  const [ev, setEv] = useState<EventCreated | null>(null);
  const [board, setBoard] = useState<EventBoard | null>(null);
  const [squadCode, setSquadCode] = useState('');
  const [team, setTeam] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = (e: EventCreated) => backend.eventBoard(e.eventId, e.adminCode).then(setBoard).catch(() => undefined);
  useEffect(() => {
    if (!ev) return;
    void refresh(ev);
    const t = setInterval(() => void refresh(ev), 15000);
    return () => clearInterval(t);
  }, [ev]);
  if (!ev) {
    return (
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stack s-12">
          <h3>Run a scrim or tournament</h3>
          <p className="muted">Create an event, share its join code with team captains, and watch every squad's connection before the first match. Squads that are not ready show up red.</p>
        </div>
        <div className="card stack s-12">
          <Field label="Event name"><input className="input" value={name} placeholder="Lahore Weekly Scrims #14" onChange={(e) => setName(e.target.value)} /></Field>
          <div><button className="btn primary" disabled={!name.trim() || busy} onClick={async () => {
            setBusy(true);
            try { setEv(await backend.createEvent(name.trim())); } catch (e) { toast(errorMessage(e), 'bad'); } finally { setBusy(false); }
          }}><CalendarPlus {...IC} /> Create event</button></div>
        </div>
      </div>
    );
  }
  return (
    <div className="stack s-16">
      <div className="card squad-head">
        <div><span className="label">Event</span><h2 className="mt-4">{board?.name ?? name}</h2></div>
        <div><span className="label">Join code for captains</span><div className="squad-code mono" style={{ fontSize: 22 }}>{ev.joinCode}</div></div>
        <div><span className="label">Admin code — keep private</span><div className="mono muted mt-4">{ev.adminCode}</div></div>
        <button className="btn sm icon" aria-label="Refresh board" onClick={() => refresh(ev)}><RefreshCw size={14} strokeWidth={1.5} /></button>
      </div>
      <div className="card flush">
        <table className="tbl">
          <thead><tr><th>Team</th><th>Squad room</th><th className="r">Players</th><th>Best region</th><th style={{ width: 260 }}>Readiness</th></tr></thead>
          <tbody>
            {(board?.squads ?? []).map((s) => (
              <tr key={s.squadCode}>
                <td style={{ fontWeight: 500 }}>{s.teamName}</td>
                <td className="mono small">{s.squadCode}</td>
                <td className="r num">{s.members}/4</td>
                <td>{s.bestRegion ? REGION_NAME[s.bestRegion] : <span className="dim">Not tested</span>}</td>
                <td><div className="row gap-12"><div className={`bar ${scoreLevel(s.readiness)}`} style={{ flex: 1 }}><i style={{ width: `${s.readiness}%` }} /></div><span className="num" style={{ width: 28, textAlign: 'right' }}>{s.readiness}</span></div></td>
              </tr>
            ))}
            {board && board.squads.length === 0 && <tr><td colSpan={5} className="muted" style={{ height: 56 }}>No squads yet. Captains add their squad room with the join code.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="card row gap-12" style={{ alignItems: 'flex-end' }}>
        <Field label="Team name"><input className="input" value={team} onChange={(e) => setTeam(e.target.value)} placeholder="Team Falcon" /></Field>
        <Field label="Squad room code"><input className="input mono" value={squadCode} onChange={(e) => setSquadCode(e.target.value.toUpperCase())} placeholder="K7P-29X" /></Field>
        <button className="btn" disabled={!team.trim() || squadCode.length < 6} onClick={async () => {
          await backend.addSquadToEvent(ev.joinCode, squadCode, team.trim()).catch((e) => toast(errorMessage(e), 'bad'));
          setTeam('');
          setSquadCode('');
          void refresh(ev);
        }}><Plus {...IC} /> Add squad</button>
      </div>
    </div>
  );
}
