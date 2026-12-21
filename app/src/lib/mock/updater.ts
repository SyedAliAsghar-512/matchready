// Mock updater for browser previews: finds 1.0.1 on a manual check and "downloads" it.
import type { UpdateInfo } from '../platform';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let checks = 0;

export const mockUpdater = {
  async check(): Promise<UpdateInfo | null> {
    checks++;
    await sleep(1100);
    // The launch check says "up to date"; a manual check finds a release (so previews can show both).
    if (checks === 1 && !new URLSearchParams(location.search).has('update')) return null;
    return {
      version: '1.0.1',
      currentVersion: '1.0.0',
      date: new Date().toISOString(),
      notes: 'Faster region estimates on StormFiber and Nayatel.\nPhone test now detects Wi-Fi scanning spikes on Android 15.\nFixed the hop view freezing when a hop never answers.',
    };
  },
  async download(onProgress: (pct: number) => void): Promise<void> {
    for (let p = 0; p <= 100; p += 4) {
      onProgress(p);
      await sleep(90);
    }
  },
  async installAndRestart(): Promise<void> {
    await sleep(600);
    location.reload();
  },
};
