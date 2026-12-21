import { useState } from 'react';
import { BellRing, Copy, Plus, Trash2 } from 'lucide-react';
import { useApp, toast } from '../../lib/store';
import { useTickets, type Ticket } from '../../lib/tickets';
import { ISP_REPORT } from '../../lib/content';
import { PTA, ispById } from '../../lib/config';
import { copyText, notify } from '../../lib/platform';
import { dateShort, dateTime, timeAgo } from '../../lib/format';
import { Empty, Field, IC, Note } from '../../components/ui';

function ptaText(t: Ticket, city: string | null): string {
  return [
    `Complaint against ${t.isp} — unresolved service quality problem`,
    `ISP ticket number: ${t.number}, opened ${dateShort(t.openedAt)} (${Math.max(1, Math.round((Date.now() - new Date(t.openedAt).getTime()) / 86400_000))} days ago).`,
    city ? `Location: ${city}.` : '',
    `My connection does not meet PTA quality limits (jitter ${PTA.limits.jitterMs} ms, packet loss ${PTA.limits.lossPct}%) at peak hours. Measurements are attached (MatchReady report, PDF).`,
    t.note ? `What the ISP said: ${t.note}` : '',
    'I request PTA to direct the ISP to resolve the fault and confirm the fix.',
  ].filter(Boolean).join('\n');
}

export function Complaints() {
  const settings = useApp((s) => s.settings)!;
  const { tickets, add, update, remove } = useTickets();
  const isp = ispById(settings.ispOverride);
  const [num, setNum] = useState('');
  const [note, setNote] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div className="complaints">
      <div className="stack s-16">
        <section className="card stack s-12">
          <h3>Log a ticket</h3>
          <p className="muted small">When you call or message {isp?.brand ?? 'your ISP'}, ask for a complaint number and save it here.</p>
          <div className="row gap-12" style={{ alignItems: 'flex-end' }}>
            <Field label="Ticket number"><input className="input mono" value={num} onChange={(e) => setNum(e.target.value)} placeholder="8812045" /></Field>
            <Field label="What they said (optional)"><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Technician visit within 48 hours" /></Field>
            <button className="btn primary" disabled={!num.trim()} onClick={() => {
              add({ isp: isp?.brand ?? 'ISP', number: num.trim(), openedAt: new Date().toISOString(), status: 'open', remindAt: new Date(Date.now() + 2 * 86400_000).toISOString(), note: note.trim() });
              setNum('');
              setNote('');
              toast('Ticket saved. We will remind you in 2 days.', 'good');
            }}><Plus {...IC} /> Save</button>
          </div>
        </section>
        {tickets.length === 0 ? <Empty title="No tickets yet">Make an ISP report, send it, and save the ticket number you get back.</Empty> : tickets.map((t) => {
          const due = t.remindAt && new Date(t.remindAt).getTime() < Date.now() && t.status === 'open';
          return (
            <section key={t.id} className="card ticket">
              <div className="row between">
                <div className="stack s-4">
                  <span className="row gap-8"><strong className="mono">{t.number}</strong><span className="tag">{t.isp}</span>{due && <span className="tag okay">Follow up today</span>}</span>
                  <span className="dim small">Opened {dateTime(t.openedAt)} · {timeAgo(t.openedAt)}{t.remindAt && t.status === 'open' ? ` · reminder ${dateShort(t.remindAt)}` : ''}</span>
                </div>
                <div className="row gap-8">
                  <select className="select" style={{ height: 30, width: 130 }} value={t.status} onChange={(e) => update(t.id, { status: e.target.value as Ticket['status'] })} aria-label="Ticket status">
                    <option value="open">Open</option><option value="escalated">Sent to PTA</option><option value="fixed">Fixed</option>
                  </select>
                  <button className="btn sm" onClick={() => { update(t.id, { remindAt: new Date(Date.now() + 2 * 86400_000).toISOString() }); void notify('Reminder set', `We'll remind you about ticket ${t.number} in 2 days.`); toast('Reminder moved to 2 days from now', 'good'); }}><BellRing size={14} strokeWidth={1.5} /> Remind in 2 days</button>
                  <button className="btn ghost sm icon" aria-label="Delete ticket" onClick={() => remove(t.id)}><Trash2 size={14} strokeWidth={1.5} /></button>
                </div>
              </div>
              {t.note && <p className="muted small mt-8">"{t.note}"</p>}
              <div className="mt-12">
                <button className="btn link small" onClick={() => setOpen(open === t.id ? null : t.id)}>{open === t.id ? 'Hide PTA complaint text' : 'Not fixed? Prepare PTA complaint text'}</button>
                {open === t.id && (
                  <div className="pta-text mt-8">
                    <pre>{ptaText(t, settings.city)}</pre>
                    <button className="btn sm" onClick={() => copyText(ptaText(t, settings.city)).then(() => toast('Complaint text copied', 'good'))}><Copy size={14} strokeWidth={1.5} /> Copy</button>
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>
      <aside className="card stack s-12">
        <h3>When to go to PTA</h3>
        <p className="muted small">{PTA.escalation}</p>
        {ISP_REPORT.ptaSteps.length > 0 && <ol className="steps small">{ISP_REPORT.ptaSteps.map((s) => <li key={s}>{s}</li>)}</ol>}
        {!PTA.complaintUrlVerified && ISP_REPORT.ptaSteps.length === 0 && <Note kind="info">Search for "PTA Complaint Management System" and use the official pta.gov.pk site only. We don't link it until we've confirmed the address.</Note>}
      </aside>
    </div>
  );
}
