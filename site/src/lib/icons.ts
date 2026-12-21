// Hand-drawn line icons: 24 px grid, 1.5 px stroke, round caps (same feel as the app's lucide set).
// Plain strings so they can be used both by the build-time HTML plugin and at runtime.

const P: Record<string, string> = {
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  wifi:
    '<path d="M2.5 8.8a14 14 0 0 1 19 0"/><path d="M5.6 12.3a9.5 9.5 0 0 1 12.8 0"/><path d="M8.7 15.7a5 5 0 0 1 6.6 0"/>' +
    '<circle cx="12" cy="19.3" r="1.1" fill="currentColor" stroke="none"/>',
  pc: '<rect x="2.5" y="3.5" width="19" height="13" rx="2"/><path d="M8 20.5h8M12 16.5v4"/>',
  router:
    '<rect x="2.5" y="13.5" width="19" height="7" rx="2"/><path d="M16.5 13.5V9.5"/>' +
    '<path d="M14 7a3.5 3.5 0 0 1 5 0"/><path d="M12.3 5.3a6 6 0 0 1 8.4 0"/>' +
    '<circle cx="6.5" cy="17" r="0.9" fill="currentColor" stroke="none"/><circle cx="9.5" cy="17" r="0.9" fill="currentColor" stroke="none"/>',
  isp:
    '<rect x="9" y="2.5" width="6" height="5" rx="1"/><rect x="2.5" y="16.5" width="6" height="5" rx="1"/>' +
    '<rect x="15.5" y="16.5" width="6" height="5" rx="1"/><path d="M12 7.5V12M5.5 16.5V12h13v4.5"/>',
  globe:
    '<circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19"/><path d="M12 2.5c2.6 2.6 4 6 4 9.5s-1.4 6.9-4 9.5c-2.6-2.6-4-6-4-9.5s1.4-6.9 4-9.5z"/>',
  server:
    '<rect x="3" y="3" width="18" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="18" height="7.5" rx="1.5"/>' +
    '<circle cx="7" cy="6.75" r="0.9" fill="currentColor" stroke="none"/><circle cx="7" cy="17.25" r="0.9" fill="currentColor" stroke="none"/>' +
    '<path d="M11 6.75h6M11 17.25h6"/>',
  download: '<path d="M12 3.5v11.5M7 10l5 5 5-5M4.5 20.5h15"/>',
  external: '<path d="M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  menu: '<path d="M3.5 7h17M3.5 12h17M3.5 17h17"/>',
  close: '<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>',
  arrow: '<path d="M4.5 12h15M13.5 6l6 6-6 6"/>',
  chevron: '<path d="M6 9.5l6 6 6-6"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4v4.5H15"/>',
  cable:
    '<path d="M4 20.5v-3M8 20.5v-3"/><rect x="2.5" y="11.5" width="7" height="6" rx="1"/><path d="M6 11.5V9a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1.5"/>' +
    '<rect x="14.5" y="10.5" width="7" height="6" rx="1"/><path d="M16 20.5v-4M20 20.5v-4"/>',
  shield: '<path d="M12 2.8l7.5 2.9v5.6c0 4.6-3.1 8.4-7.5 9.9-4.4-1.5-7.5-5.3-7.5-9.9V5.7z"/>',
};

export type IconName = keyof typeof P;

export function icon(name: string, size = 18, cls = 'icon'): string {
  const body = P[name];
  if (!body) return '';
  return (
    `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`
  );
}
