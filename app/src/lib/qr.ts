import QRCode from 'qrcode';

/** Real QR code as an SVG string (dark modules on white, so phone cameras read it reliably). */
export function qrSvg(text: string): Promise<string> {
  return QRCode.toString(text, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0d0f14', light: '#ffffff' } });
}
