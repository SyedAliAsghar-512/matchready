import { Building2, Globe, Monitor, Router, Server, Smartphone, Wifi } from 'lucide-react';
import type { CheckReport, Level, Zone } from '../../lib/types';
import { cls, ms } from '../../lib/format';
import { regionPlace } from '../../lib/regions';
import { LevelIcon } from '../../components/ui';

const ZONES: { zone: Zone; label: string; icon: typeof Wifi }[] = [
  { zone: 'phone', label: 'Phone', icon: Smartphone },
  { zone: 'wifi', label: 'Wi-Fi', icon: Wifi },
  { zone: 'pc', label: 'PC', icon: Monitor },
  { zone: 'router', label: 'Router', icon: Router },
  { zone: 'isp', label: 'ISP', icon: Building2 },
  { zone: 'international', label: 'International', icon: Globe },
  { zone: 'server', label: 'Game server', icon: Server },
];

function sub(r: CheckReport, z: Zone): string {
  switch (z) {
    case 'phone': return r.phone ? `${ms(r.phone.toPc.medianMs)} ms to PC` : 'Not tested';
    case 'wifi': return r.wifi?.info?.rssiDbm != null ? `${r.wifi.info.rssiDbm} dBm · ch ${r.wifi.info.channel}` : 'Not tested';
    case 'pc': return r.link.kind === 'ethernet' ? `Ethernet ${r.link.speedMbps && r.link.speedMbps >= 1000 ? '1 Gbps' : `${r.link.speedMbps ?? ''} Mbps`}` : 'On Wi-Fi';
    case 'router': return r.router ? `${ms(r.router.medianMs)} ms${r.bufferbloat ? ` · load ${r.bufferbloat.grade}` : ''}` : '–';
    case 'isp': return `${r.isp?.brand ?? 'ISP'} · ${ms(r.firstHop?.medianMs)} ms`;
    case 'international': return r.route?.detour ? `via ${r.route.detour.via} +${r.route.detour.extraMs} ms` : `${ms(r.internet?.medianMs)} ms abroad`;
    case 'server': {
      const reg = r.regions[0];
      if (!reg?.estimate) return '–';
      const place = regionPlace(reg);
      return `${ms(reg.calibratedMs ?? reg.estimate.medianMs)} ms · ${place.closer ? 'near you' : place.text.split(' ')[0]}`;
    }
  }
}

/** Phone → Wi-Fi → PC → Router → ISP → International → Server with travelling dots. */
export function ConnectionMap({ report, compact }: { report: CheckReport; compact?: boolean }) {
  const levels = ZONES.map((z) => report.zones[z.zone]);
  const segLevel = (i: number): Level => (levels[i] === 'info' || levels[i + 1] === 'info' ? 'info' : levels[i + 1]);
  return (
    <div className={cls('cmap', compact && 'compact')} role="img" aria-label={`Connection map: ${ZONES.map((z, i) => `${z.label} ${levels[i]}`).join(', ')}`}>
      {ZONES.map((z, i) => (
        <div key={z.zone} className="cmap-cell">
          <div className={cls('cmap-node', levels[i])}>
            <div className="cmap-icon">
              <z.icon size={18} strokeWidth={1.5} />
            </div>
            <div className="cmap-text">
              <span className="cmap-label">{z.label}</span>
              <span className="cmap-sub num">{sub(report, z.zone)}</span>
              {levels[i] !== 'good' && levels[i] !== 'info' && (
                <span className="cmap-status"><LevelIcon level={levels[i]} size={12} />{levels[i] === 'bad' ? 'Problem' : 'Weak spot'}</span>
              )}
            </div>
          </div>
          {i < ZONES.length - 1 && (
            <div className={cls('cmap-seg', segLevel(i))} aria-hidden>
              {segLevel(i) !== 'info' && (
                <span className="cmap-rail">
                  <i className="anim" style={{ animationDelay: `${(i * 0.23) % 1.6}s` }} />
                  <i className="anim" style={{ animationDelay: `${(i * 0.23 + 0.8) % 1.6}s` }} />
                </span>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
