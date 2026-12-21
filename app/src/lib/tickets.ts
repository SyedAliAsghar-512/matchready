// Complaint tracker: ISP ticket numbers, reminders and PTA escalation. Stored locally only.
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { isTauri } from './api';

export interface Ticket {
  id: string;
  isp: string;
  number: string;
  openedAt: string;
  status: 'open' | 'escalated' | 'fixed';
  remindAt: string | null;
  note: string;
}
interface TicketState {
  tickets: Ticket[];
  add(t: Omit<Ticket, 'id'>): void;
  update(id: string, patch: Partial<Ticket>): void;
  remove(id: string): void;
}

const seed: Ticket[] = isTauri
  ? []
  : [{
      id: 't1', isp: 'PTCL', number: '8812045', openedAt: new Date(Date.now() - 3 * 86400_000).toISOString(), status: 'open',
      remindAt: new Date(Date.now() + 86400_000).toISOString(), note: 'Agent said a technician will check the route within 48 hours.',
    }];

export const useTickets = create<TicketState>()(
  persist(
    (set, get) => ({
      tickets: seed,
      add: (t) => set({ tickets: [{ ...t, id: Math.random().toString(36).slice(2, 9) }, ...get().tickets] }),
      update: (id, patch) => set({ tickets: get().tickets.map((t) => (t.id === id ? { ...t, ...patch } : t)) }),
      remove: (id) => set({ tickets: get().tickets.filter((t) => t.id !== id) }),
    }),
    { name: 'mr.tickets' },
  ),
);
