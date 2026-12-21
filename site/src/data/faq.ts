// Built-in FAQ, used when ../content/faq.json is not present at build time.
// Answers use markdown-lite (links, **bold**, `code`, lists).
export interface FaqItem {
  q: string;
  a: string;
}

export const BUILTIN_FAQ: FaqItem[] = [
  {
    q: 'Is MatchReady free?',
    a: 'Yes. No account, no trial, no paid tier. Downloads come from GitHub Releases only.',
  },
  {
    q: 'Can it get my PUBG MOBILE account banned?',
    a:
      'MatchReady never touches the game. It does not read or change game files or memory, does not inject anything, ' +
      'does not redirect or tunnel game traffic and never sends packets to game ports. It measures your network from your PC. ' +
      'The optional Advanced capture reads only packet headers and timing (never contents) on your own PC.',
  },
  {
    q: 'Will it lower my ping?',
    a:
      'Not by itself. It finds where the delay comes from. Some causes you can fix at home and they do help: phone Wi-Fi ' +
      'spikes, a crowded Wi-Fi channel, bufferbloat, someone downloading. Others are on the ISP or game side; for those you ' +
      'get an ISP report or a clear "it is not you" answer, so you stop chasing fixes that cannot work.',
  },
  {
    q: 'Why is the ping in MatchReady different from the game?',
    a:
      'PUBG MOBILE does not publish where its servers are. MatchReady estimates each region by timing connections to cloud ' +
      'data centres in that region, and labels those numbers as estimated. Add a screenshot of the in-game server list and it ' +
      'stores the gap per region, so later estimates line up with what the game shows.',
  },
  {
    q: 'Do I need a PC or laptop? I play on my phone.',
    a:
      'The full check runs on a Mac or Windows PC on the same network as your phone; the phone part is a QR code test in the ' +
      'phone browser. If you have no PC at all, you can still join a squad: open the Squad Check link your leader sends and ' +
      'your phone runs a light test in the browser.',
  },
  {
    q: 'What is the best way to connect my phone?',
    a:
      'By cable. A USB-C Ethernet adapter into the router, or into the PC with sharing turned on, removes the Wi-Fi spikes ' +
      'that cause most "random" lag. On Wi-Fi, stay close to the router on 5 GHz and turn off Wi-Fi scanning and auto-switch ' +
      'to mobile data. The app has setup guides for Samsung, Xiaomi, Infinix, Tecno, Vivo, Oppo, realme and iPhone.',
  },
  {
    q: 'Does it change my router or Windows settings?',
    a:
      'Never on its own. Every change is either a step you follow or a one-click action you approve, and those can be undone ' +
      'automatically. It never presses anything on your router; the modem restart guide tells you what to do and when.',
  },
  {
    q: 'Does it need admin rights?',
    a:
      'Not for normal checks. Only Advanced tools ask: Find my server and Read server list (packet timing capture) and ' +
      'one-click Windows Internet Sharing. The app explains why before the system asks.',
  },
  {
    q: 'Will it use a lot of data on 4G home internet?',
    a:
      'Every test is time-limited and can be cancelled. On Jazz, Zong or any metered connection it asks before running the ' +
      'load and speed tests, and Settings has a data-saving mode.',
  },
  {
    q: 'What goes into the ISP report?',
    a:
      'Your ISP and connection type, router model, setup (for example "Phone → Ethernet → PC → Ethernet → Router"), the exact ' +
      'game server and data centre, your ping with timestamps, the route with the problem hop, peak versus off-peak, PTA ' +
      'limits, and one clear request. Export as PDF, WhatsApp-ready text or copy. You can hide your IP addresses with one switch.',
  },
  {
    q: 'Why does macOS or Windows warn me when I open it?',
    a:
      'The builds are not signed with a paid Apple or Microsoft certificate yet, so the system cannot check who made them. ' +
      'The [install guide](../install/) shows the exact clicks. Only download from the GitHub Releases page.',
  },
  {
    q: 'What does it upload?',
    a:
      'Nothing unless you agree at setup. If you do, it shares anonymous results: your ISP network number, the city you ' +
      'picked, region pings and the score, plus game server addresses it found. Never your IP, name, Wi-Fi name or MAC ' +
      'address. See [Privacy](../privacy/).',
  },
  {
    q: 'Does it work outside Pakistan?',
    a:
      'Yes. Pick "Other country" at setup. Checks, routes and region estimates work anywhere; ISP contacts and PTA steps are ' +
      'for Pakistan.',
  },
  {
    q: 'Is MatchReady made by KRAFTON or Tencent?',
    a:
      'No. MatchReady is an independent tool made by Syed Ali Asghar (Fast Ali). It is not affiliated with KRAFTON, Level ' +
      'Infinite or Tencent.',
  },
];
