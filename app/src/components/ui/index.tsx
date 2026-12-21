import { useEffect, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CircleCheck, TriangleAlert, CircleX, CircleMinus, X, Info } from 'lucide-react';
import type { Level } from '../../lib/types';
import { LEVEL_WORD, cls } from '../../lib/format';

export const IC = { size: 16, strokeWidth: 1.5 } as const;
export const IC18 = { size: 18, strokeWidth: 1.5 } as const;

const LEVEL_ICON = { good: CircleCheck, okay: TriangleAlert, bad: CircleX, info: CircleMinus } as const;

export function Status({ level, children, size = 14 }: { level: Level; children?: ReactNode; size?: number }) {
  const I = LEVEL_ICON[level];
  return (
    <span className={cls('st', level)}>
      <I size={size} strokeWidth={1.75} aria-hidden />
      <span>{children ?? LEVEL_WORD[level]}</span>
    </span>
  );
}

export function LevelIcon({ level, size = 16 }: { level: Level; size?: number }) {
  const I = LEVEL_ICON[level];
  return <I size={size} strokeWidth={1.75} className={`c-${level}`} aria-label={LEVEL_WORD[level]} />;
}

export function Num({ v, unit, className }: { v: ReactNode; unit?: string; className?: string }) {
  return (
    <span className={cls('num', className)}>
      {v}
      {unit && <span className="unit">{unit}</span>}
    </span>
  );
}

export function PageHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {actions && <div className="row gap-8">{actions}</div>}
    </header>
  );
}

export function Segmented<T extends string>({
  value, options, onChange, size, label,
}: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; size?: 'sm'; label: string }) {
  return (
    <div className={cls('seg', size)} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, tabs, onChange }: { value: T; tabs: { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" type="button" aria-selected={t.id === value} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="toggle"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function Note({ kind = 'info', children, icon }: { kind?: 'info' | 'warn' | 'bad' | 'good'; children: ReactNode; icon?: ReactNode }) {
  const I = kind === 'warn' ? TriangleAlert : kind === 'bad' ? CircleX : kind === 'good' ? CircleCheck : Info;
  return (
    <div className={cls('note', kind)}>
      {icon ?? <I {...IC} aria-hidden />}
      <div>{children}</div>
    </div>
  );
}

export function Empty({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="empty">
      {icon}
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

export function Choice({ checked, onClick, title, sub, icon, right }: { checked: boolean; onClick: () => void; title: ReactNode; sub?: ReactNode; icon?: ReactNode; right?: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={checked} className="choice" onClick={onClick}>
      <span className="radio" aria-hidden />
      {icon}
      <span className="stack s-4" style={{ flex: 1, minWidth: 0 }}>
        <span style={{ fontWeight: 500 }}>{title}</span>
        {sub && <span className="choice-sub">{sub}</span>}
      </span>
      {right}
    </button>
  );
}

function useEsc(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
}

export function Drawer({ open, onClose, title, children, actions }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; actions?: ReactNode }) {
  useEsc(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="overlay" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} />
          <motion.aside
            className="drawer"
            role="dialog"
            aria-modal="true"
            initial={{ x: 40, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 40, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <div className="drawer-head">
              <h2 style={{ flex: 1 }}>{title}</h2>
              {actions}
              <button className="btn ghost icon" onClick={onClose} aria-label="Close">
                <X {...IC} />
              </button>
            </div>
            <div className="drawer-body">{children}</div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

export function Modal({ open, onClose, children, label }: { open: boolean; onClose: () => void; children: ReactNode; label: string }) {
  useEsc(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="overlay" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} />
          <motion.div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={label}
            initial={{ opacity: 0, x: '-50%', y: 'calc(-50% + 8px)' }}
            animate={{ opacity: 1, x: '-50%', y: '-50%' }}
            exit={{ opacity: 0, x: '-50%', y: 'calc(-50% + 8px)' }}
            transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
          >
            {children}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

/** Staggered enter for lists of cards (30–40 ms). */
export function Stagger({ children, className, i }: { children: ReactNode; className?: string; i: number }) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.26, delay: i * 0.035, ease: [0.2, 0.8, 0.2, 1] }}
    >
      {children}
    </motion.div>
  );
}

export function KV({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v], i) => (
        <div key={i} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className="spin" aria-hidden>
      <circle cx="8" cy="8" r="6" fill="none" stroke="var(--line-strong)" strokeWidth="1.5" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
