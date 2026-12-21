import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { qrSvg } from '../lib/qr';
import { copyText } from '../lib/platform';
import { toast } from '../lib/store';

/** QR code panel. Pass `svg` from the engine (PhoneSession.qrSvg) or let it render `url`. */
export function QrBox({ url, svg, caption, size = 168 }: { url: string; svg?: string; caption?: string; size?: number }) {
  const [markup, setMarkup] = useState(svg ?? '');
  useEffect(() => {
    if (svg) setMarkup(svg);
    else qrSvg(url).then(setMarkup).catch(() => setMarkup(''));
  }, [url, svg]);
  return (
    <div className="qrbox">
      <div className="qr" style={{ width: size, height: size }} role="img" aria-label={`QR code for ${url}`} dangerouslySetInnerHTML={{ __html: markup }} />
      <div className="stack s-8" style={{ minWidth: 0 }}>
        {caption && <span className="muted small">{caption}</span>}
        <div className="row gap-4">
          <code className="qr-url ellipsis">{url}</code>
          <button className="btn ghost sm icon" aria-label="Copy link" onClick={() => copyText(url).then(() => toast('Link copied', 'good'))}><Copy size={14} strokeWidth={1.5} /></button>
        </div>
      </div>
    </div>
  );
}
