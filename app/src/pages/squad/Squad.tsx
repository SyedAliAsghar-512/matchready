import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { Crown, LogIn, Play, Plus, Smartphone, UserMinus, Users } from 'lucide-react';
import type { CheckReport, RegionId } from '../../lib/types';
import type { SquadState } from '../../lib/extra-types';
import { backend, type SquadConnection } from '../../lib/backend';
import { useCheck, toast } from '../../lib/store';
import { REGION_NAME, REGION_SHORT } from '../../lib/config';
import { VERDICT_TEXT, cls, ms, pct, pingLevel, pingStatus, verdictLevel } from '../../lib/format';
import { errorMessage } from '../../lib/api';
import { fixById } from '../../lib/content';
import { QrBox } from '../../components/QrBox';
import { MiniScore } from '../../components/charts';
import { Field, IC, Note, PageHead, Spinner, Status, Tabs, Toggle } from '../../components/ui';
import { Certificate, Organizer } from './Organizer';
import './squad.css';

type Tab = 'room' | 'cert' | 'organizer';
const fmtCode = (c: string) => (c.length === 6 ? `${c.slice(0, 3)}-${c.slice(3)}` : c);

export function Squad() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'room';
  return (
    <div className="page">
      <PageHead title="Squad" sub="Check all four of you at once and pick the region that works for everyone. No accounts — just a nickname and a room code." />
      <Tabs<Tab> value={tab} onChange={(t) => setParams({ tab: t })} tabs={[{ id: 'room', label: 'Squad check' }, { id: 'cert', label: 'Tournament certificate' }, { id: 'organizer', label: 'Organizer' }]} />
      {tab === 'room' && <Room />}
      {tab === 'cert' && <Certificate />}
      {tab === 'organizer' && <Organizer />}
    </div>
  );
}

function toSquadResult(r: CheckReport) {
  return {
    score: r.score, verdict: r.verdict, light: false,
    regions: r.regions.slice(0, 3).map((x) => ({ regionId: x.regionId, ms: x.calibratedMs ?? x.estimate?.medianMs ?? null, jitterMs: r.internet?.jitterMs ?? null, lossPct: r.internet?.lossPct ?? null })),
    issues: r.issues.filter((i) => i.severity === 'critical' || i.severity === 'warning').slice(0, 2).map((i) => ({ title: i.title, fix: i.fixId ?? '' })),
  };
}

function Room() {
  const [nick, setNick] = useState(localStorage.getItem('mr.nick') ?? 'Fast Ali');
  const [code, setCode] = useState('');
  const [regions, setRegions] = useState<RegionId[]>(['me', 'asia', 'eu']);
  const [state, setState] = useState<SquadState | null>(null);
  const [room, setRoom] = useState<{ code: string; joinUrl: string; leader: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [liveOn, setLiveOn] = useState(false);
  const conn = useRef<SquadConnection | null>(null);
  const startCheck = useCheck((s) => s.start);

  useEffect(() => () => conn.current?.close(), []);
  useEffect(() => useCheck.subscribe((s, prev) => {
    if (conn.current && prev.phase === 'running' && s.phase === 'done' && s.report) conn.current.sendResult(toSquadResult(s.report));
  }), []);

  const connect = (c: string, joinUrl: string, leader: boolean, token?: string) => {
    localStorage.setItem('mr.nick', nick);
    const cn = backend.squad.connect(c, nick, token);
    cn.on('state', setState);
    cn.on('start', () => void startCheck('quick'));
    cn.on('kicked', () => { toast('The leader removed you from the room.', 'info'); leave(); });
    cn.on('closed', () => setState((s) => (s ? { ...s } : s)));
    conn.current = cn;
    setRoom({ code: c, joinUrl, leader });
  };
  const create = async () => {
    setBusy(true);
    try {
      const r = await backend.squad.create(nick, regions);
      connect(r.code, r.joinUrl, true, r.leaderToken);
    } catch (e) {
      toast(`Could not create a room: ${errorMessage(e)}`, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const join = () => connect(code.replace(/[^A-Za-z0-9]/g, '').toUpperCase(), '', false);
  const leave = () => {
    conn.current?.close();
    conn.current = null;
    setRoom(null);
    setState(null);
    setLiveOn(false);
  };

  if (!room) {
    return (
      <div className="grid-2">
        <section className="card stack s-16">
          <div><h3 className="row gap-8"><Crown {...IC} className="dim" /> Create a room</h3><p className="muted mt-4">You become the leader. Share the code; teammates on PC join in MatchReady, phone-only teammates open the link.</p></div>
          <Field label="Your nickname"><input className="input" maxLength={20} value={nick} onChange={(e) => setNick(e.target.value)} /></Field>
          <div className="field">
            <span className="field-label">Regions to compare</span>
            <div className="chips">
              {(['me', 'asia', 'eu', 'krjp'] as RegionId[]).map((r) => (
                <button key={r} className="chip" aria-pressed={regions.includes(r)} onClick={() => setRegions(regions.includes(r) ? regions.filter((x) => x !== r) : [...regions, r])}>{REGION_SHORT[r]}</button>
              ))}
            </div>
          </div>
          <div><button className="btn primary" disabled={!nick.trim() || !regions.length || busy} onClick={create}>{busy ? <Spinner /> : <Plus {...IC} />} Create room</button></div>
        </section>
        <section className="card stack s-16">
          <div><h3 className="row gap-8"><LogIn {...IC} className="dim" /> Join a room</h3><p className="muted mt-4">Type the code your squad leader shared, like K7P-29X.</p></div>
          <Field label="Room code"><input className="input mono" placeholder="K7P-29X" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} /></Field>
          <Field label="Your nickname"><input className="input" maxLength={20} value={nick} onChange={(e) => setNick(e.target.value)} /></Field>
          <div><button className="btn" disabled={code.replace(/[^A-Za-z0-9]/g, '').length < 6 || !nick.trim()} onClick={join}>Join room</button></div>
        </section>
        <p className="dim small" style={{ gridColumn: 'span 2' }}>Rooms close after 3 hours. Only nicknames, scores and pings are shared — never IP addresses.</p>
      </div>
    );
  }

  const members = state?.members ?? [];
  const phase = state?.phase ?? 'lobby';
  const meId = room.leader ? state?.leaderId : members.find((m) => m.nickname === nick)?.id;
  const expires = state ? Math.max(0, Math.round((new Date(state.expiresAt).getTime() - Date.now()) / 60000)) : 180;
  const regionIds = (members.find((m) => m.result)?.result?.regions.map((r) => r.regionId) ?? regions) as RegionId[];

  return (
    <div className="stack s-16">
      <section className="card squad-head">
        <div>
          <span className="label">Room code</span>
          <div className="squad-code mono">{fmtCode(room.code)}</div>
          <p className="dim small">{members.length}/6 players · closes in {Math.floor(expires / 60)} h {expires % 60} min</p>
        </div>
        {room.leader && room.joinUrl && <QrBox url={room.joinUrl} caption="Phone-only teammates: scan to join in the browser (light test)." size={112} />}
        <div className="stack s-8" style={{ alignItems: 'flex-end' }}>
          {room.leader && phase === 'lobby' && <button className="btn primary" disabled={members.length < 2} onClick={() => conn.current?.start()}><Play size={14} strokeWidth={1.5} /> Start together</button>}
          {(phase === 'results' || phase === 'live') && (
            <label className="row gap-8 small"><Toggle checked={liveOn} onChange={(v) => { setLiveOn(v); conn.current?.goLive(v); }} label="Live squad dots" /> Live squad dots</label>
          )}
          <button className="btn ghost sm" onClick={leave}>Leave room</button>
        </div>
      </section>

      {phase === 'lobby' && (
        <section className="card">
          <div className="card-head"><h3 className="row gap-8"><Users {...IC} className="dim" /> Lobby</h3><span className="dim small">{room.leader ? 'Start when everyone is in.' : 'Waiting for the leader to start.'}</span></div>
          <ul className="members">
            {members.map((m) => (
              <li key={m.id}>
                <span className={cls('dot', m.connected ? 'good' : 'info')} />
                <strong>{m.nickname}</strong>
                {m.id === state?.leaderId && <span className="tag">Leader</span>}
                {m.id === meId && <span className="tag accent">You</span>}
                <span className="dim small">{m.client === 'web' ? 'Phone browser — light test' : 'MatchReady app — full test'}</span>
                <span className="spacer" />
                {room.leader && m.id !== state?.leaderId && <button className="btn ghost sm" onClick={() => conn.current?.kick(m.id)}><UserMinus size={14} strokeWidth={1.5} /> Remove</button>}
              </li>
            ))}
            {members.length < 4 && <li className="dim"><Spinner /> Waiting for teammates…</li>}
          </ul>
        </section>
      )}

      {phase !== 'lobby' && (
        <>
          {state?.bestRegion && (
            <div className="best-region">
              <span className="label">Best region for this squad</span>
              <div className="row gap-12 mt-8" style={{ alignItems: 'baseline' }}>
                <span className="big-num" style={{ fontSize: 28 }}>{REGION_NAME[state.bestRegion.regionId]}</span>
                <span className="muted">everyone is under <strong className="num" style={{ color: 'var(--text-1)' }}>{state.bestRegion.worstMs} ms</strong> — picked by the slowest player, not the average</span>
              </div>
            </div>
          )}
          <section className="card flush">
            <table className="tbl">
              <thead>
                <tr><th>Player</th><th>Score</th>{regionIds.map((r) => <th key={r} className="r">{REGION_SHORT[r]}</th>)}<th className="r">Jitter</th><th className="r">Loss</th><th>Status</th>{phase === 'live' && <th>Live</th>}</tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const res = m.result;
                  return (
                    <tr key={m.id}>
                      <td>
                        <span className="row gap-8"><strong>{m.nickname}</strong>{m.id === meId && <span className="tag accent">You</span>}</span>
                        {m.light && <span className="sub row gap-4" style={{ display: 'flex' }}><Smartphone size={12} strokeWidth={1.5} /> Phone (light test)</span>}
                      </td>
                      <td>{res ? <MiniScore score={res.score} size={30} /> : <Spinner />}</td>
                      {regionIds.map((r) => {
                        const v = res?.regions.find((x) => x.regionId === r)?.ms ?? null;
                        const best = state?.bestRegion?.regionId === r;
                        return <td key={r} className={cls('r num', best && 'best-col')}>{res ? <span style={{ color: pingStatus(v).color }}>{ms(v)}</span> : '–'}</td>;
                      })}
                      <td className="r num">{res ? ms(res.regions[0]?.jitterMs) : '–'}</td>
                      <td className="r num">{res ? `${pct(res.regions[0]?.lossPct)}%` : '–'}</td>
                      <td>{res ? <Status level={verdictLevel(res.verdict)}>{VERDICT_TEXT[res.verdict]}</Status> : <span className="dim small">Testing…</span>}</td>
                      {phase === 'live' && <td><LiveDot ms={m.live?.rttMs ?? null} /></td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
          {members.some((m) => m.result?.issues.length) && (
            <section className="card">
              <h3>What each player should fix</h3>
              <div className="stack s-8 mt-12">
                {members.filter((m) => m.result?.issues.length).map((m) => (
                  <div key={m.id} className="fix-row">
                    <strong>{m.nickname}</strong>
                    <div className="stack s-4">
                      {m.result!.issues.map((i) => <span key={i.title}><span className="c-okay">{i.title}.</span> <span className="muted">{fixById(i.fix)?.title ?? i.fix}</span></span>)}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
          {phase === 'testing' && <Note kind="info">Everyone is testing at the same moment, so the numbers are comparable. Phone players run a lighter browser test.</Note>}
        </>
      )}
    </div>
  );
}

function LiveDot({ ms: v }: { ms: number | null }) {
  const lv = v == null ? 'bad' : pingLevel(v);
  return <span className="row gap-8"><span className={cls('dot', lv)} /><span className="num small">{v ?? 'lost'}{v != null && <span className="unit">ms</span>}</span></span>;
}
