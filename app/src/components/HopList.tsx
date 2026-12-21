import { motion } from 'motion/react';
import type { Hop, Zone } from '../lib/types';
import { cls, ms, pct } from '../lib/format';
import './hoplist.css';

const ZONE_SHORT: Record<Zone, string> = {
  phone: 'Phone', wifi: 'Wi-Fi', pc: 'PC', router: 'Home', isp: 'ISP', international: 'Abroad', server: 'Server',
};

/** Hop view: hops slide in (40 ms stagger), plain labels, problem marker, harmless-loss note. */
export function HopList({ hops, hideIps }: { hops: Hop[]; hideIps?: boolean }) {
  const max = Math.max(1, ...hops.map((h) => h.stats.medianMs ?? 0));
  return (
    <ol className="hops">
      {hops.map((h, i) => {
        const silent = h.stats.received === 0;
        const harmless = !silent && h.stats.lossPct > 0 && !h.lossCarriesForward;
        return (
          <motion.li
            key={h.ttl}
            className={cls('hop', h.delayStartsHere && 'problem', silent && 'silent')}
            initial={{ opacity: 0, x: -8 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.22, delay: i * 0.04, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <span className="hop-ttl num">{h.ttl}</span>
            <span className="hop-rail" aria-hidden><i /></span>
            <span className="hop-main">
              <span className="row gap-8">
                <strong>{h.label}</strong>
                <span className="tag">{ZONE_SHORT[h.zone]}</span>
                {h.delayStartsHere && <span className="tag bad">Delay starts here</span>}
              </span>
              <span className="dim small">
                {silent ? 'Does not answer test pings. Normal for many routers.' : [h.asnName, h.city, h.ip && !hideIps ? h.ip : null].filter(Boolean).join(' · ')}
              </span>
              {harmless && <span className="small c-info hop-note">{pct(h.stats.lossPct)}% loss here only — this router just ignores some pings. Harmless, because later hops lose nothing.</span>}
            </span>
            <span className="hop-bar" aria-hidden><i style={{ width: `${((h.stats.medianMs ?? 0) / max) * 100}%` }} /></span>
            <span className="hop-ms num">{silent ? '*' : <>{ms(h.stats.medianMs)}<span className="unit">ms</span></>}</span>
          </motion.li>
        );
      })}
    </ol>
  );
}
