// Evidence mode: a Quick check 3 times a day for 7 days (off-peak, evening, night) while the app
// is open, so an ISP report can show the problem is persistent. Stored locally.
import { useEffect } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { isTauri } from './api';
import { useCheck } from './store';

export const SLOTS = [
  { label: 'Morning', from: 10, to: 13 },
  { label: 'Evening', from: 17, to: 20 },
  { label: 'Night', from: 21, to: 24 },
] as const;

export interface EvidenceSlot { day: number; slot: number; checkId: string; at: string; score: number }
interface EvidenceState {
  active: boolean;
  startedAt: string | null;
  done: EvidenceSlot[];
  pending: { day: number; slot: number } | null;
  start(): void;
  stop(): void;
  record(s: EvidenceSlot): void;
  setPending(p: { day: number; slot: number } | null): void;
}

function seed(): Pick<EvidenceState, 'active' | 'startedAt' | 'done'> {
  if (isTauri) return { active: false, startedAt: null, done: [] };
  const start = new Date(Date.now() - 3 * 86400_000);
  start.setHours(9, 0, 0, 0);
  const done: EvidenceSlot[] = [];
  const scores = [82, 61, 44, 79, 58, 39, 85, 63, 47];
  for (let d = 0; d < 3; d++)
    for (let s = 0; s < 3; s++) {
      const at = new Date(start.getTime() + d * 86400_000);
      at.setHours(SLOTS[s].from + 1, 12);
      done.push({ day: d, slot: s, checkId: `h-ev-${d}-${s}`, at: at.toISOString(), score: scores[d * 3 + s] });
    }
  return { active: true, startedAt: start.toISOString(), done };
}

export const useEvidence = create<EvidenceState>()(
  persist(
    (set, get) => ({
      ...seed(),
      pending: null,
      start: () => set({ active: true, startedAt: new Date().toISOString(), done: [], pending: null }),
      stop: () => set({ active: false, pending: null }),
      record: (s) => set({ done: [...get().done.filter((x) => !(x.day === s.day && x.slot === s.slot)), s], pending: null }),
      setPending: (p) => set({ pending: p }),
    }),
    { name: 'mr.evidence', partialize: (s) => ({ active: s.active, startedAt: s.startedAt, done: s.done }) },
  ),
);

export function evidenceDay(startedAt: string | null, now = Date.now()): number {
  if (!startedAt) return 0;
  const s = new Date(startedAt);
  s.setHours(0, 0, 0, 0);
  return Math.floor((now - s.getTime()) / 86400_000);
}

/** Runs a Quick check when an evidence slot is due and nothing else is running. */
export function useEvidenceScheduler(enabled: boolean) {
  useEffect(() => {
    // Browser previews show seeded evidence only; real scheduling happens in the desktop app.
    if (!enabled || !isTauri) return;
    let lastInput = Date.now();
    const onInput = () => (lastInput = Date.now());
    window.addEventListener('pointerdown', onInput);
    window.addEventListener('keydown', onInput);
    const tick = () => {
      const ev = useEvidence.getState();
      if (!ev.active || !ev.startedAt) return;
      const day = evidenceDay(ev.startedAt);
      if (day > 6) {
        ev.stop();
        return;
      }
      const h = new Date().getHours();
      const slot = SLOTS.findIndex((s) => h >= s.from && h < s.to);
      if (slot < 0 || ev.done.some((d) => d.day === day && d.slot === slot)) return;
      const chk = useCheck.getState();
      // Only when nothing on screen would be replaced by a new check, and the user is away.
      if (chk.phase !== 'idle' || (!document.hidden && Date.now() - lastInput < 120_000)) return;
      ev.setPending({ day, slot });
      void chk.start('quick');
    };
    const unsub = useCheck.subscribe((s, prev) => {
      const ev = useEvidence.getState();
      if (ev.pending && prev.phase === 'running' && s.phase === 'done' && s.report) {
        ev.record({ ...ev.pending, checkId: s.report.id, at: s.report.finishedAt, score: s.report.score });
      }
    });
    const first = window.setTimeout(tick, 15_000);
    const t = window.setInterval(tick, 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
      unsub();
      window.removeEventListener('pointerdown', onInput);
      window.removeEventListener('keydown', onInput);
    };
  }, [enabled]);
}
