// Hand-drawn line illustrations: 1.5 px strokes in --text-3 with one accent/status highlight.
import './illus.css';

const S = { fill: 'none', stroke: 'var(--text-3)', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

export type Led = 'on' | 'off' | 'blink' | 'red' | 'red-blink';

/** Fibre ONT with POWER / PON / LOS / LAN / WLAN lights. */
export function OntIllustration({ leds, width = 300, label = 'Fibre ONT' }: { leds: Partial<Record<'POWER' | 'PON' | 'LOS' | 'LAN' | 'WLAN', Led>>; width?: number; label?: string }) {
  const names = ['POWER', 'PON', 'LOS', 'LAN', 'WLAN'] as const;
  return (
    <svg viewBox="0 0 300 170" width={width} role="img" aria-label={`${label}: ${names.map((n) => `${n} ${leds[n] ?? 'off'}`).join(', ')}`}>
      <path {...S} d="M78 58 L70 14 M222 58 L230 14" />
      <circle cx="70" cy="12" r="2" {...S} />
      <circle cx="230" cy="12" r="2" {...S} />
      <rect x="24" y="58" width="252" height="78" rx="12" {...S} />
      <path {...S} d="M36 136 v8 h20 v-8 M244 136 v8 h20 v-8" />
      <path {...S} d="M24 112 h252" opacity="0.5" />
      {names.map((n, i) => {
        const x = 60 + i * 45;
        const st = leds[n] ?? 'off';
        const color = st.startsWith('red') ? 'var(--bad)' : 'var(--good)';
        const lit = st !== 'off';
        return (
          <g key={n}>
            {lit && <circle cx={x} cy={84} r={9} fill={color} opacity={0.14} className={st.endsWith('blink') ? 'led-blink anim' : undefined} />}
            <circle cx={x} cy={84} r={4} fill={lit ? color : 'none'} stroke={lit ? color : 'var(--text-3)'} strokeWidth={1.5} className={st.endsWith('blink') ? 'led-blink anim' : undefined} />
            <text x={x} y={103} textAnchor="middle" fontSize="9" fill="var(--text-3)" letterSpacing="0.06em" fontWeight="600">{n}</text>
          </g>
        );
      })}
      {[0, 1, 2, 3].map((i) => <rect key={i} x={108 + i * 22} y={118} width={14} height={10} rx={2} {...S} />)}
      <path {...S} d="M24 124 C 10 124, 6 140, 0 150" stroke="var(--info)" opacity="0.8" />
      <text x="150" y="162" textAnchor="middle" fontSize="10" fill="var(--text-3)">{label}</text>
    </svg>
  );
}

/** Ethernet cable sliding into a laptop port; loops until `plugged`. */
export function CablePlug({ plugged, width = 360 }: { plugged: boolean; width?: number }) {
  return (
    <svg viewBox="0 0 360 180" width={width} role="img" aria-label={plugged ? 'Ethernet cable plugged in' : 'Plug an Ethernet cable into your PC'}>
      {/* laptop body, side view of the port edge */}
      <rect x="214" y="40" width="130" height="86" rx="8" {...S} />
      <path {...S} d="M204 126 h150 l-8 14 h-134 z" />
      <rect x="226" y="52" width="106" height="62" rx="3" {...S} opacity="0.5" />
      {/* RJ45 port on the left edge */}
      <rect x="208" y="92" width="10" height="20" rx="2" stroke={plugged ? 'var(--good)' : 'var(--text-3)'} strokeWidth={1.5} fill="var(--bg-2)" />
      <circle cx="226" cy="120" r="2.5" fill={plugged ? 'var(--good)' : 'var(--bg-4)'} className={plugged ? 'led-blink anim' : undefined} />
      {/* cable + plug */}
      <g className={plugged ? 'plug-in' : 'plug-loop anim'}>
        <path d="M0 150 C 70 150, 90 102, 160 102" fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinecap="round" />
        <rect x="160" y="94" width="34" height="16" rx="3" fill="var(--bg-2)" stroke="var(--accent)" strokeWidth={1.5} />
        <rect x="194" y="96" width="14" height="12" rx="1.5" fill="var(--bg-2)" stroke="var(--accent)" strokeWidth={1.5} />
        <path d="M197 99 h8 M197 102 h8 M197 105 h8" stroke="var(--accent)" strokeWidth={0.8} opacity="0.7" />
        <path d="M168 94 l8 -6 h10" fill="none" stroke="var(--accent)" strokeWidth={1.2} strokeLinecap="round" />
      </g>
      {plugged && (
        <g className="pop-in">
          <circle cx="279" cy="83" r="16" fill="var(--good-dim)" />
          <path d="M271 83 l6 6 l10 -12" fill="none" stroke="var(--good)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="draw-check" />
        </g>
      )}
    </svg>
  );
}

export function PhoneIllus({ width = 60, highlight }: { width?: number; highlight?: boolean }) {
  return (
    <svg viewBox="0 0 60 104" width={width} aria-hidden>
      <rect x="6" y="2" width="48" height="98" rx="9" {...S} stroke={highlight ? 'var(--accent)' : 'var(--text-3)'} />
      <path {...S} d="M24 9 h12" />
      <rect x="11" y="16" width="38" height="70" rx="2" {...S} opacity="0.45" />
      <path {...S} d="M26 100 v-3 h8 v3" />
    </svg>
  );
}

export function UsbAdapterIllus({ width = 110 }: { width?: number }) {
  return (
    <svg viewBox="0 0 110 50" width={width} aria-hidden>
      <rect x="2" y="20" width="16" height="10" rx="3" {...S} />
      <path {...S} d="M18 25 h18" stroke="var(--accent)" />
      <rect x="36" y="12" width="50" height="26" rx="6" {...S} />
      <rect x="86" y="17" width="18" height="16" rx="2" {...S} />
      <path {...S} d="M90 33 v-4 h10 v4" opacity="0.6" />
      <circle cx="46" cy="25" r="1.6" fill="var(--good)" />
    </svg>
  );
}

export function PcIllus({ width = 110, highlight }: { width?: number; highlight?: boolean }) {
  return (
    <svg viewBox="0 0 120 90" width={width} aria-hidden>
      <rect x="4" y="4" width="84" height="56" rx="5" {...S} stroke={highlight ? 'var(--accent)' : 'var(--text-3)'} />
      <path {...S} d="M38 60 l-4 14 h24 l-4 -14 M28 76 h36" />
      <rect x="96" y="14" width="20" height="62" rx="3" {...S} />
      <path {...S} d="M101 24 h10 M101 30 h10" />
      <circle cx="106" cy="66" r="2" {...S} />
    </svg>
  );
}

export function RouterIllus({ width = 120 }: { width?: number }) {
  return (
    <svg viewBox="0 0 120 70" width={width} aria-hidden>
      <path {...S} d="M30 30 L24 4 M90 30 L96 4" />
      <rect x="8" y="30" width="104" height="30" rx="7" {...S} />
      {[0, 1, 2, 3].map((i) => <circle key={i} cx={26 + i * 12} cy={45} r={2} fill={i < 2 ? 'var(--good)' : 'none'} stroke={i < 2 ? 'var(--good)' : 'var(--text-3)'} strokeWidth={1.2} />)}
      <path {...S} d="M80 45 h20" opacity="0.5" />
    </svg>
  );
}

export function ServerRackIllus({ width = 90 }: { width?: number }) {
  return (
    <svg viewBox="0 0 90 110" width={width} aria-hidden>
      <rect x="6" y="4" width="78" height="102" rx="6" {...S} />
      {[0, 1, 2, 3].map((i) => (
        <g key={i}>
          <rect x="14" y={14 + i * 22} width="62" height="16" rx="2" {...S} />
          <circle cx="22" cy={22 + i * 22} r="1.8" fill={i === 1 ? 'var(--accent)' : 'var(--text-3)'} />
          <path {...S} d={`M48 ${22 + i * 22} h22`} opacity="0.5" />
        </g>
      ))}
    </svg>
  );
}

/** Compact Phone (PCAPdroid) → .pcap file → this computer, for half-width cards. */
export function PhoneCaptureIllus({ width = '100%' }: { width?: number | string }) {
  const dash = { stroke: 'var(--accent)', strokeWidth: 1.75, strokeDasharray: '4 5', fill: 'none' };
  return (
    <svg viewBox="0 0 310 116" width={width} style={{ maxWidth: 360 }} role="img" aria-label="The phone records with PCAPdroid, then the .pcap file goes to this computer">
      <g transform="translate(25 18)"><PhoneG /></g>
      <circle cx="50" cy="52" r="8" {...S} />
      <circle cx="50" cy="52" r="3" fill="var(--text-3)" />
      <path {...S} d="M40 76 h20" opacity="0.6" />
      <path d="M76 56 H126" {...dash} />
      <g transform="translate(133 38)"><FileG /></g>
      <path d="M174 56 H204" {...dash} />
      <path d="M198 50 l7 6 l-7 6" stroke="var(--accent)" strokeWidth={1.75} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <g transform="translate(206 14)"><PcG highlight /></g>
      <text x="50" y="108" fontSize="10" fill="var(--text-3)" textAnchor="middle">Phone (PCAPdroid)</text>
      <text x="150" y="108" fontSize="10" fill="var(--accent)" textAnchor="middle">.pcap file</text>
      <text x="256" y="108" fontSize="10" fill="var(--text-3)" textAnchor="middle">This computer</text>
    </svg>
  );
}

/** One-line diagram of a connection setup, e.g. Phone → adapter → PC → router. */
export function SetupDiagram({ kind }: { kind: 'wired-through-pc' | 'emulator' | 'usb-mirror' | 'hotspot' | 'phone-capture' }) {
  const line = (x1: number, x2: number, dashed = false, color = 'var(--accent)') => (
    <path d={`M${x1} 60 H${x2}`} stroke={color} strokeWidth={1.75} strokeDasharray={dashed ? '4 5' : undefined} fill="none" />
  );
  return (
    <svg viewBox="0 0 520 120" width="100%" style={{ maxWidth: 520 }} role="img" aria-label={kind === 'phone-capture' ? 'Setup diagram: the phone records with PCAPdroid and sends the .pcap file to this computer' : `Setup diagram: ${kind}`}>
      {kind === 'phone-capture' ? (
        <>
          <g transform="translate(96 22)"><PhoneG /></g>
          <circle cx="121" cy="58" r="8" {...S} />
          <circle cx="121" cy="58" r="3" fill="var(--text-3)" />
          <path {...S} d="M111 80 h20" opacity="0.6" />
          <path d="M148 60 H218" stroke="var(--accent)" strokeWidth={1.75} strokeDasharray="4 5" fill="none" />
          <g transform="translate(224 42)"><FileG /></g>
          <path d="M262 60 H326" stroke="var(--accent)" strokeWidth={1.75} strokeDasharray="4 5" fill="none" />
          <path d="M320 54 l7 6 l-7 6" stroke="var(--accent)" strokeWidth={1.75} fill="none" strokeLinecap="round" strokeLinejoin="round" />
          <g transform="translate(330 16)"><PcG highlight /></g>
          <text x="121" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">Phone (PCAPdroid)</text>
          <text x="241" y="112" fontSize="10" fill="var(--accent)" textAnchor="middle">.pcap file</text>
          <text x="380" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">This computer reads it</text>
        </>
      ) : kind === 'emulator' ? (
        <>
          <g transform="translate(150 16)"><PcG highlight /></g>
          {line(270, 360)}
          <g transform="translate(360 32)"><RouterG /></g>
          <text x="210" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">Emulator on this PC</text>
          <text x="420" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">Router</text>
        </>
      ) : (
        <>
          <g transform="translate(20 22)"><PhoneG /></g>
          {kind === 'hotspot' ? (
            <g transform="translate(78 44)">
              {[10, 18, 26].map((r) => <path key={r} d={`M${30 - r * 0.7} ${16 - r * 0.5} a ${r} ${r} 0 0 1 ${r * 1.4} 0`} stroke="var(--okay)" strokeWidth={1.5} fill="none" />)}
            </g>
          ) : kind === 'usb-mirror' ? (
            line(66, 170, false)
          ) : (
            <>
              {line(66, 104)}
              <g transform="translate(104 46)"><AdapterG /></g>
              {line(164, 196)}
            </>
          )}
          <g transform="translate(196 16)"><PcG highlight /></g>
          {line(316, 380)}
          <g transform="translate(380 32)"><RouterG /></g>
          <text x="44" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">{kind === 'usb-mirror' ? 'iPhone (USB)' : 'Phone'}</text>
          {kind === 'wired-through-pc' && <text x="134" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">USB-C Ethernet</text>}
          {kind === 'hotspot' && <text x="134" y="112" fontSize="10" fill="var(--okay)" textAnchor="middle">PC hotspot (Wi-Fi)</text>}
          <text x="256" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">{kind === 'usb-mirror' ? 'Mac' : 'PC'} (shares internet)</text>
          <text x="440" y="112" fontSize="10" fill="var(--text-3)" textAnchor="middle">Router</text>
        </>
      )}
    </svg>
  );
}

function PhoneG() {
  return (
    <g>
      <rect x="6" y="2" width="38" height="72" rx="7" {...S} />
      <path {...S} d="M20 8 h10" />
    </g>
  );
}
function FileG() {
  // A page with a folded corner and a few "packet" lines.
  return (
    <g>
      <path d="M0 0 h24 l10 10 v26 h-34 z" fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" />
      <path d="M24 0 v10 h10" fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" />
      <path {...S} d="M7 18 h20 M7 24 h14 M7 30 h17" opacity="0.7" />
    </g>
  );
}
function AdapterG() {
  return (
    <g>
      <rect x="0" y="4" width="44" height="22" rx="5" {...S} />
      <rect x="44" y="8" width="16" height="14" rx="2" {...S} />
      <circle cx="9" cy="15" r="1.6" fill="var(--good)" />
    </g>
  );
}
function PcG({ highlight }: { highlight?: boolean }) {
  return (
    <g>
      <rect x="4" y="4" width="92" height="60" rx="5" {...S} stroke={highlight ? 'var(--accent)' : 'var(--text-3)'} />
      <path {...S} d="M42 64 l-4 12 h24 l-4 -12" />
    </g>
  );
}
function RouterG() {
  return (
    <g>
      <path {...S} d="M24 22 L18 0 M96 22 L102 0" />
      <rect x="4" y="22" width="112" height="30" rx="7" {...S} />
      <circle cx="22" cy="37" r="2" fill="var(--good)" />
      <circle cx="34" cy="37" r="2" fill="var(--good)" />
    </g>
  );
}
