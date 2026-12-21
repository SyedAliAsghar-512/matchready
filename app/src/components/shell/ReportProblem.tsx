import { useState } from 'react';
import { backend } from '../../lib/backend';
import { useApp, toast } from '../../lib/store';
import { errorMessage } from '../../lib/api';
import { Field, Modal } from '../ui';

/** "Report a problem" form → backend /v1/feedback. Diagnostics are opt-in and never include IPs. */
export function ReportProblem({ open, onClose, context }: { open: boolean; onClose: () => void; context?: string }) {
  const env = useApp((s) => s.env);
  const settings = useApp((s) => s.settings);
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [diag, setDiag] = useState(true);
  const [sending, setSending] = useState(false);

  const send = async () => {
    setSending(true);
    try {
      const r = await backend.feedback({
        installId: settings?.shareAnonymous ? settings.installId : undefined,
        appVersion: env?.appVersion ?? '1.0.0',
        os: `${env?.os ?? 'unknown'} ${env?.osVersion ?? ''}`.trim(),
        message: context ? `${message}\n\n[screen error] ${context}` : message,
        email: email.trim() || undefined,
        diagnostics: diag ? { link: env?.link.kind, linkSpeed: env?.link.speedMbps, arch: env?.arch, region: settings?.gameRegion, city: settings?.city } : undefined,
      });
      toast(`Thanks. Your report was sent (reference ${r.id}).`, 'good');
      setMessage('');
      onClose();
    } catch (e) {
      toast(`Could not send: ${errorMessage(e)}. Check your internet and try again.`, 'bad');
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} label="Report a problem">
      <div className="stack s-16">
        <div>
          <h2>Report a problem</h2>
          <p className="muted mt-4">Tell us what you were doing and what went wrong. Syed Ali Asghar reads every report.</p>
        </div>
        <Field label="What happened?">
          <textarea className="textarea" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="The Full check stopped at 'Route to the server' and never finished." autoFocus />
        </Field>
        <Field label="Email (optional)" hint="Only if you want a reply.">
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        </Field>
        <label className="check small muted">
          <input type="checkbox" checked={diag} onChange={(e) => setDiag(e.target.checked)} />
          Include app version, OS and connection type (no IP addresses or network names)
        </label>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!message.trim() || sending} onClick={send}>{sending ? 'Sending…' : 'Send report'}</button>
        </div>
      </div>
    </Modal>
  );
}
