import { Copy, ImageDown } from 'lucide-react';
import type { CheckReport } from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { copyText } from '../../lib/platform';
import { toast, useApp } from '../../lib/store';
import { VERDICT_TEXT, dateShort, ms, verdictLevel } from '../../lib/format';
import { REGION_NAME } from '../../lib/config';
import { IC, Modal, Status } from '../../components/ui';
import { MiniScore } from '../../components/charts';
import { Logo } from '../../components/shell/Shell';

/** Share card: a compact image of the result (no IPs, no network names). */
export function ShareCard({ open, onClose, report }: { open: boolean; onClose: () => void; report: CheckReport }) {
  const settings = useApp((s) => s.settings);
  const region = report.regions.find((r) => r.regionId === settings?.gameRegion) ?? report.regions[0];
  const text = `MatchReady ${report.score}/100 — ${VERDICT_TEXT[report.verdict]}. ${report.isp?.brand ?? ''}${settings?.city ? `, ${settings.city}` : ''}: ${region ? `${region.name} ${ms(region.calibratedMs ?? region.estimate?.medianMs)} ms, ` : ''}jitter ${ms(report.internet?.jitterMs)} ms, loss ${report.internet?.lossPct ?? 0}%.`;
  return (
    <Modal open={open} onClose={onClose} label="Share card">
      <h2>Share card</h2>
      <p className="muted mt-4">No IP addresses or network names are included.</p>
      <div className="share-card mt-16">
        <div className="row between">
          <span className="row gap-8"><Logo size={16} /><strong>MatchReady</strong></span>
          <span className="dim small">{dateShort(report.finishedAt)}</span>
        </div>
        <div className="row gap-16 mt-16">
          <MiniScore score={report.score} size={64} />
          <div className="stack s-4">
            <Status level={verdictLevel(report.verdict)}>{VERDICT_TEXT[report.verdict]}</Status>
            <span className="muted small">{report.isp?.brand ?? 'Unknown ISP'}{settings?.city ? ` · ${settings.city}` : ''} · {report.link.kind === 'ethernet' ? 'Wired' : 'Wi-Fi'}</span>
          </div>
        </div>
        <div className="share-stats mt-16">
          <div><span className="label">{region ? REGION_NAME[region.regionId] : 'Region'}</span><span className="num">{ms(region?.calibratedMs ?? region?.estimate?.medianMs)}<span className="unit">ms</span></span></div>
          <div><span className="label">Jitter</span><span className="num">{ms(report.internet?.jitterMs)}<span className="unit">ms</span></span></div>
          <div><span className="label">Loss</span><span className="num">{report.internet?.lossPct ?? 0}<span className="unit">%</span></span></div>
          <div><span className="label">Under load</span><span className="num">{report.bufferbloat?.grade ?? '–'}</span></div>
        </div>
      </div>
      <div className="row mt-16" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={() => copyText(text).then(() => toast('Result copied as text', 'good'))}><Copy {...IC} /> Copy text</button>
        <button className="btn primary" onClick={async () => {
          try {
            const r = await api.shareCard(report.id);
            toast(`Saved to ${r.pngPath}`, 'good', { label: 'Open', run: () => void api.openPath(r.pngPath) });
          } catch (e) {
            toast(errorMessage(e), 'bad');
          }
        }}><ImageDown {...IC} /> Save image</button>
      </div>
    </Modal>
  );
}
