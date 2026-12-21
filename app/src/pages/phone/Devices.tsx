import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Cpu, Gamepad2, CircleQuestionMark, Laptop, RefreshCw, Router, Smartphone, Tv } from 'lucide-react';
import type { LanDevice } from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { useApp } from '../../lib/store';
import { maskIp } from '../../lib/format';
import { Empty, Note, Spinner } from '../../components/ui';

const KIND_ICON = { phone: Smartphone, computer: Laptop, tv: Tv, router: Router, console: Gamepad2, iot: Cpu, unknown: CircleQuestionMark } as const;
const KIND_WORD = { phone: 'Phone', computer: 'Computer', tv: 'TV', router: 'Router', console: 'Console', iot: 'Smart device', unknown: 'Unknown' } as const;

export function Devices() {
  const nav = useNavigate();
  const hide = useApp((s) => !!s.settings?.hideIpsInReports);
  const [list, setList] = useState<LanDevice[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scan = () => {
    setBusy(true);
    setErr(null);
    api.getLanDevices().then(setList).catch((e) => setErr(errorMessage(e))).finally(() => setBusy(false));
  };
  useEffect(scan, []);
  const unknown = (list ?? []).filter((d) => d.kind === 'unknown');
  return (
    <div className="stack s-16">
      <div className="row between">
        <p className="muted">Everything that answered on your home network. Names come from each device; the maker comes from its network card.</p>
        <button className="btn sm" onClick={scan} disabled={busy}><RefreshCw size={14} strokeWidth={1.5} className={busy ? 'spin' : undefined} /> Scan again</button>
      </div>
      {err && <Empty title="Could not scan your network">{err}</Empty>}
      {!list && !err && <p className="row gap-8 muted"><Spinner /> Looking for devices… this takes a few seconds.</p>}
      {list && (
        <div className="card flush">
          <table className="tbl">
            <thead><tr><th>Device</th><th>Type</th><th>Maker</th><th>IP address</th><th>Hardware address</th><th /></tr></thead>
            <tbody>
              {list.map((d) => {
                const I = KIND_ICON[d.kind];
                return (
                  <tr key={d.ip}>
                    <td><span className="row gap-8"><I size={16} strokeWidth={1.5} className={d.kind === 'unknown' ? 'c-okay' : 'dim'} />{d.hostname ?? <span className="muted">No name</span>}</span></td>
                    <td className="muted">{KIND_WORD[d.kind]}</td>
                    <td>{d.vendor ?? '–'}</td>
                    <td className="mono small">{maskIp(d.ip, false)}</td>
                    <td className="mono small dim">{d.mac ? (hide ? `${d.mac.slice(0, 8)}:••:••:••` : d.mac) : '–'}</td>
                    <td>{d.isThisPc && <span className="tag accent">This PC</span>}{d.isRouter && <span className="tag">Router</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {unknown.length > 0 && (
        <Note kind="warn">
          <strong>{unknown.length} device{unknown.length > 1 ? 's' : ''} we can't identify.</strong> It may be a smart plug or a neighbour using your Wi-Fi. If you don't recognise it, change the Wi-Fi password — every device you own will need the new one.
          <div className="mt-8"><button className="btn sm" onClick={() => nav('/fix?fix=change-wifi-password')}>How to change the password</button></div>
        </Note>
      )}
    </div>
  );
}
