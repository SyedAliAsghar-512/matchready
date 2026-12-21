// Guides and copy written by the content team in ../content/*.json.
// Files are read as raw text and parsed defensively, so a missing or half-written file never
// breaks the build or the app — the matching screen shows an empty state instead.

export interface Fix {
  id: string; title: string; summary: string;
  steps: { text: string; note?: string }[];
  level: 'easy' | 'medium' | 'advanced'; time: string; proven: boolean;
  appliesTo: string[]; related?: string[];
  sources?: { title: string; url: string }[];
}
export interface PhoneBrand {
  id: string; name: string; os: 'android' | 'ios';
  sections: { title: string; why: string; path: string; steps: string[] }[];
  note?: string;
}
export interface RouterGuide {
  id: string; match: { manufacturer?: string; model?: string[] }; name: string; isps: string[];
  adminUrl: string; loginHint: string; tasks: { id: string; title: string; steps: string[] }[];
}
export type LearnVisual = 'ping' | 'jitter' | 'loss' | 'bufferbloat' | 'nat' | 'cgnat' | 'route';
export interface LearnTopic { id: string; title: string; short: string; body: string[]; visual: LearnVisual }
export interface Myth { id: string; claim: string; verdict: 'myth' | 'partly' | 'true'; explanation: string; source?: string | { title: string; url: string } }
export interface GearItem { id: string; name: string; why: string; whatToBuy: string; priceHintPkr?: string | number; priority: number | string }
export interface RestartGuide {
  steps: { id: string; title: string; body: string; seconds?: number; illustration: string }[];
  warnings: string[];
  ledGuide: { led: string; normal: string; problem: string; action: string }[];
}
export interface IspReportContent {
  requests: { id: string; when: string; text: string }[];
  intro: string; ptaSteps: string[]; disclaimer: string;
}
export interface FaqItem { q: string; a: string }

const raw = import.meta.glob('../../../content/*.json', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;

function load(name: string): unknown {
  const key = Object.keys(raw).find((k) => k.endsWith(`/${name}.json`));
  if (!key) return null;
  try {
    return JSON.parse(raw[key]);
  } catch {
    console.warn(`content/${name}.json could not be parsed`);
    return null;
  }
}

function arr<T>(v: unknown, field: string, ok: (x: T) => boolean): T[] {
  if (!v || typeof v !== 'object') return [];
  const a = (v as Record<string, unknown>)[field];
  if (!Array.isArray(a)) return [];
  return (a as T[]).filter((x) => x && typeof x === 'object' && ok(x));
}

const str = (x: unknown) => typeof x === 'string' && x.length > 0;

export const FIXES: Fix[] = arr<Fix>(load('fixes'), 'fixes', (f) => str(f.id) && str(f.title)).map((f) => ({
  ...f,
  steps: Array.isArray(f.steps) ? f.steps.map((s) => (typeof s === 'string' ? { text: s } : s)) : [],
  appliesTo: Array.isArray(f.appliesTo) ? f.appliesTo : [],
}));
export const PHONE_BRANDS: PhoneBrand[] = arr<PhoneBrand>(load('phone-brands'), 'brands', (b) => str(b.id) && Array.isArray(b.sections));
export const ROUTERS: RouterGuide[] = arr<RouterGuide>(load('routers'), 'routers', (r) => str(r.id) && Array.isArray(r.tasks));
export const LEARN: LearnTopic[] = arr<LearnTopic>(load('learn'), 'topics', (t) => str(t.id) && Array.isArray(t.body));
export const MYTHS: Myth[] = arr<Myth>(load('myths'), 'myths', (m) => str(m.id) && str(m.claim));
export const GEAR: GearItem[] = arr<GearItem>(load('gear'), 'items', (g) => str(g.id) && str(g.name));
export const FAQ: FaqItem[] = arr<FaqItem>(load('faq'), 'items', (f) => str(f.q));

const restartRaw = load('restart-guide') as Partial<RestartGuide> | null;
export const RESTART: RestartGuide = {
  steps: Array.isArray(restartRaw?.steps) && restartRaw.steps.length
    ? restartRaw.steps
    : [
        { id: 'los', title: 'Check the LOS light first', body: 'If LOS is red or blinking, the fibre itself has a fault. Restarting will not fix it — call your ISP.', illustration: 'ont-los' },
        { id: 'off', title: 'Turn the ONT and router off', body: 'Switch both off at the wall. Leave them off so the line fully resets.', seconds: 45, illustration: 'ont-off' },
        { id: 'ont-on', title: 'Turn the ONT on', body: 'Wait until the PON light stops blinking and stays steady.', seconds: 90, illustration: 'ont-pon' },
        { id: 'router-on', title: 'Turn the router on', body: 'If your router is a separate box, turn it on now and wait for Wi-Fi to come back.', seconds: 60, illustration: 'router-on' },
        { id: 'retest', title: 'Run a check again', body: 'Compare the new result with the one before the restart.', illustration: 'retest' },
      ],
  warnings: Array.isArray(restartRaw?.warnings) && restartRaw.warnings.length
    ? restartRaw.warnings
    : ['Never press the reset pinhole. It erases your ISP settings and you may need a technician.'],
  ledGuide: Array.isArray(restartRaw?.ledGuide) ? restartRaw.ledGuide : [],
};

const ispReportRaw = load('isp-report') as Partial<IspReportContent> | null;
export const ISP_REPORT: IspReportContent = {
  requests: Array.isArray(ispReportRaw?.requests) && ispReportRaw.requests.length
    ? ispReportRaw.requests
    : [
        { id: 'fix-loss', when: 'loss', text: 'Please check my line for packet loss and fix it so loss stays below the PTA limit of 1%.' },
        { id: 'fix-jitter', when: 'jitter', text: 'Please fix the unstable latency (jitter) on my connection so it stays below the PTA limit of 15 ms.' },
        { id: 'fix-route', when: 'route', text: 'Please check the international route to the Middle East; traffic is taking a detour that adds delay.' },
      ],
  intro: typeof ispReportRaw?.intro === 'string' ? ispReportRaw.intro : 'I am reporting a problem with my internet connection. The measurements below were taken on a wired connection.',
  ptaSteps: Array.isArray(ispReportRaw?.ptaSteps) ? ispReportRaw.ptaSteps : [],
  disclaimer: typeof ispReportRaw?.disclaimer === 'string' ? ispReportRaw.disclaimer : 'Measured with MatchReady. Region pings are estimates unless marked as measured to the game server.',
};

export const CONTENT_MISSING = {
  fixes: FIXES.length === 0,
  phoneBrands: PHONE_BRANDS.length === 0,
  routers: ROUTERS.length === 0,
  learn: LEARN.length === 0,
  myths: MYTHS.length === 0,
  gear: GEAR.length === 0,
};

export function fixById(id: string | null | undefined): Fix | undefined {
  return id ? FIXES.find((f) => f.id === id) : undefined;
}
