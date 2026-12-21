import { useState } from 'react';
import { useNavigate } from 'react-router';
import { FileText, RotateCw, Share2, TableProperties } from 'lucide-react';
import type { CheckReport, Zone } from '../../lib/types';
import { useApp, useCheck } from '../../lib/store';
import { KIND_META, VERDICT_TEXT, clock, dateShort, ms, pingStatus, verdictLevel } from '../../lib/format';
import { regionPlace } from '../../lib/regions';
import { ScoreRing, Sparkline } from '../../components/charts';
import { IC, PageHead, Stagger, Status } from '../../components/ui';
import { IssueCard } from '../../components/IssueCard';
import { ConnectionMap } from './ConnectionMap';
import { TechDetails } from './TechDetails';
import { ShareCard } from './ShareCard';
import { GamePingAsk } from '../../components/GamePingAsk';

const CHAIN: Zone[] = ['phone', 'wifi', 'pc', 'router', 'isp', 'international', 'server'];
const WHERE: Record<Zone, string> = {
  phone: "your phone's connection", wifi: 'Wi-Fi', pc: 'this PC', router: 'your router', isp: "your ISP's network",
  international: 'the international link', server: 'the game server side',
};

export function summarize(r: CheckReport): string {
  const tested = CHAIN.filter((z) => r.zones[z] !== 'info');
  const weak = tested.filter((z) => r.zones[z] === 'bad' || r.zones[z] === 'okay');
  if (!weak.length) return `Everything from your PC to the game server looks healthy${r.isp ? ` on ${r.isp.brand}` : ''}.`;
  const firstWeak = CHAIN.indexOf(weak[0]);
  const noun: Record<Zone, string> = { phone: 'phone', wifi: 'Wi-Fi', pc: 'PC', router: 'router', isp: r.isp?.brand ?? 'ISP', international: 'international link', server: 'game server' };
  const fine = tested.filter((z) => CHAIN.indexOf(z) < firstWeak && r.zones[z] === 'good').map((z) => noun[z]);
  const list = fine.length > 1 ? `${fine.slice(0, -1).join(', ')} and ${fine[fine.length - 1]}` : fine[0];
  const finePart = fine.length ? `Your ${list} ${fine.length > 1 ? 'are' : 'is'} fine. ` : '';
  const first = `The first weak spot is ${WHERE[weak[0]].replace("your ISP's", r.isp ? `${r.isp.brand}'s` : "your ISP's")}`;
  const more = weak[1] ? `, and ${WHERE[weak[1]].replace("your ISP's", r.isp ? `${r.isp.brand}'s` : "your ISP's")} adds delay too.` : '.';
  return finePart + first + more;
}

export function Results({ report }: { report: CheckReport }) {
  const nav = useNavigate();
  const start = useCheck((s) => s.start);
  const settings = useApp((s) => s.settings);
  const [details, setDetails] = useState(false);
  const [share, setShare] = useState(false);
  const top = report.issues.filter((i) => i.severity !== 'note' || report.issues.length <= 3).slice(0, 3);
  const notes = report.issues.filter((i) => !top.includes(i));
  const lv = verdictLevel(report.verdict);
  const chosen = report.regions.find((r) => r.regionId === settings?.gameRegion) ?? report.regions[0];

  return (
    <div className="page">
      <PageHead
        title="Check results"
        sub={`${KIND_META[report.kind].label} check · ${dateShort(report.finishedAt)}, ${clock(report.finishedAt)} · ${report.link.kind === 'ethernet' ? 'Ethernet' : 'Wi-Fi'}${report.isp ? ` · ${report.isp.brand}` : ''}`}
        actions={
          <>
            <button className="btn ghost" onClick={() => setDetails(true)}><TableProperties {...IC} /> Show technical details</button>
            <button className="btn" onClick={() => start(report.kind)}><RotateCw {...IC} /> Run again</button>
          </>
        }
      />

      <section className="card res-hero">
        <ScoreRing score={report.score} size={152} />
        <div className="res-verdict">
          <Status level={lv} size={16}>{VERDICT_TEXT[report.verdict]}</Status>
          <h2 className="res-summary">{summarize(report)}</h2>
          {chosen?.estimate && (
            <div className="res-chosen">
              <span className="dim small">{chosen.name}</span>
              <span className="num" style={{ fontWeight: 600 }}>{ms(chosen.estimate.medianMs)}<span className="unit">ms</span></span>
              <Sparkline values={chosen.estimate.samples} width={96} height={20} />
              {chosen.gameMs != null && <span className="dim small num">game said {chosen.gameMs} ms</span>}
              {chosen.physicsMinMs != null && !regionPlace(chosen).closer && <span className="dim small num">· fastest possible {chosen.physicsMinMs} ms</span>}
              {regionPlace(chosen).closer && <span className="dim small">· server is near you ({regionPlace(chosen).text})</span>}
            </div>
          )}
        </div>
        <div className="res-actions">
          <button className="btn primary" onClick={() => nav(`/reports?check=${report.id}`)}><FileText {...IC} /> Make ISP report</button>
          <button className="btn" onClick={() => setShare(true)}><Share2 {...IC} /> Share card</button>
        </div>
      </section>

      <section className="section">
        <span className="label section-label">Where the delay is</span>
        <div className="card"><ConnectionMap report={report} /></div>
      </section>

      <section className="section">
        <span className="label section-label">{top.length === 1 && top[0].severity === 'good' ? 'Result' : `What to fix first`}</span>
        <div className="stack s-8">
          {top.map((i, n) => (
            <Stagger key={i.id} i={n}><IssueCard issue={i} rank={top.length > 1 ? n + 1 : undefined} /></Stagger>
          ))}
        </div>
        {notes.length > 0 && (
          <p className="dim small mt-12">Also noted: {notes.map((n) => n.title).join(' · ')}</p>
        )}
      </section>

      <section className="section">
        <GamePingAsk
          defaultRegion={chosen?.regionId}
          measuredMs={chosen?.calibratedMs ?? chosen?.estimate?.medianMs ?? null}
          hint="Open Settings › Basic › Server in PUBG MOBILE (just look, don't switch) and type the ping next to the server you play on. Your next checks will match the game's own numbers."
        />
      </section>

      <section className="section">
        <span className="label section-label">Game regions</span>
        <div className="card flush">
          <table className="tbl">
            <thead>
              <tr><th>Region</th><th>Likely data center</th><th className="r">From your PC</th><th className="r">Game says</th><th className="r">Players on your ISP</th><th className="r">Fastest possible</th><th>Status</th></tr>
            </thead>
            <tbody>
              {report.regions.map((r) => {
                const place = regionPlace(r, settings?.country === 'PK');
                const st = pingStatus(r.calibratedMs ?? r.estimate?.medianMs);
                return (
                <tr key={r.regionId} className={r.regionId === settings?.gameRegion ? 'sel' : undefined}>
                  <td>{r.name}{r.regionId === settings?.gameRegion && <span className="tag accent" style={{ marginLeft: 8 }}>You play here</span>}</td>
                  <td className={place.closer ? undefined : 'muted'}>{place.text}{place.closer && <span className="sub">closer than {place.assumedCity}</span>}</td>
                  <td className="r num">{ms(r.calibratedMs ?? r.estimate?.medianMs)} <span className="dim">ms</span></td>
                  <td className="r num">{r.gameMs != null ? <>{r.gameMs} <span className="dim">ms</span></> : <span className="dim">–</span>}</td>
                  <td className="r num">{r.communityMedianMs != null ? <>{r.communityMedianMs} <span className="dim">ms</span></> : <span className="dim">–</span>}</td>
                  <td className="r num dim">{place.closer ? '–' : `${r.physicsMinMs ?? '–'} ms`}</td>
                  <td><Status level={st.level}>{st.word}</Status></td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="dim small mt-8">"From your PC" is estimated from cloud servers in each region, adjusted with your saved game readings.</p>
      </section>

      <TechDetails open={details} onClose={() => setDetails(false)} report={report} />
      <ShareCard open={share} onClose={() => setShare(false)} report={report} />
    </div>
  );
}
