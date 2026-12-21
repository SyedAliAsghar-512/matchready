// Keyword matching for Pakistani internet-disruption news.
//
// An item is relevant when it mentions a cable / internet keyword AND a disruption word.
// The disruption requirement keeps routine news ("2Africa lands in Karachi", "PTA issues
// licence for satellite internet") from raising incidents.

export interface CableKeyword {
  id: string;
  name: string; // display name
  re: RegExp;
}

export const CABLES: CableKeyword[] = [
  { id: "smw4", name: "SMW-4", re: /\b(?:smw[\s-]?4|sea[\s-]?me[\s-]?we[\s-]?4)\b/i },
  { id: "smw5", name: "SMW-5", re: /\b(?:smw[\s-]?5|sea[\s-]?me[\s-]?we[\s-]?5)\b/i },
  { id: "aae1", name: "AAE-1", re: /\baae[\s-]?1\b/i },
  { id: "imewe", name: "IMEWE", re: /\bimewe\b/i },
  { id: "peace", name: "PEACE", re: /\bpeace\s+(?:submarine\s+|undersea\s+)?cables?\b/i },
  { id: "2africa", name: "2Africa", re: /\b2africa\b/i },
  { id: "tw1", name: "TW1", re: /\btw[\s-]?1\b/i },
  { id: "africa1", name: "Africa-1", re: /\bafrica[\s-]?1\b/i },
];

const GENERIC_CABLE = /\b(?:submarine|undersea|sub-sea|subsea)\s+(?:internet\s+)?cables?\b/i;
const NATIONAL = /\binternet\s+(?:slowdown|slow[\s-]?down|outage|outages|disruption|disruptions)\b/i;
const PTA = /\bPTA\b/; // case-sensitive: the regulator, not the word "pta"
const INTERNET = /\binternet\b/i;
const DISRUPTION =
  /\b(?:fault|faults|faulty|cut|cuts|damage|damaged|disrupt\w*|outage\w*|slow\w*|degrad\w*|down|repair\w*|maintenance|snapped|broken|breakdown|restor\w*|suspend\w*|shut\s?down|shutdown|problem\w*|affected)\b/i;

export interface Match {
  topic: "cable" | "national";
  cables: string[]; // cable ids (empty for generic / national)
  keywords: string[];
}

export function matchNews(title: string, summary: string): Match | null {
  const text = `${title} \n ${summary}`;
  const keywords: string[] = [];
  const cables: string[] = [];
  for (const c of CABLES) {
    if (c.re.test(text)) {
      cables.push(c.id);
      keywords.push(c.name);
    }
  }
  const generic = GENERIC_CABLE.test(text);
  if (generic) keywords.push("submarine cable");
  const national = NATIONAL.test(text);
  if (national) keywords.push(NATIONAL.exec(text)![0].toLowerCase());
  const pta = PTA.test(text) && INTERNET.test(text);
  if (pta) keywords.push("PTA + internet");
  if (keywords.length === 0) return null;
  if (!national && !DISRUPTION.test(text)) return null;
  return { topic: cables.length || generic ? "cable" : "national", cables, keywords };
}

export function cableName(id: string): string {
  return CABLES.find((c) => c.id === id)?.name ?? id;
}
