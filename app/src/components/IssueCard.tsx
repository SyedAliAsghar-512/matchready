import { useNavigate } from 'react-router';
import { ArrowRight } from 'lucide-react';
import type { Issue } from '../lib/types';
import { ZONE_LABEL, cls, severityLevel } from '../lib/format';
import { fixById } from '../lib/content';
import { LevelIcon } from './ui';

const SEV_WORD = { critical: 'Fix now', warning: 'Worth fixing', note: 'Good to know', good: 'All good' } as const;

export function IssueCard({ issue, rank }: { issue: Issue; rank?: number }) {
  const nav = useNavigate();
  const lv = severityLevel(issue.severity);
  const fix = fixById(issue.fixId);
  const toFix = () => {
    if (!issue.fixId) return;
    if (issue.fixId.startsWith('isp-report')) nav(`/reports?request=${issue.id}`);
    else nav(`/fix?fix=${issue.fixId}`);
  };
  return (
    <article className={cls('issue', lv)}>
      <div className="issue-icon"><LevelIcon level={lv} size={18} /></div>
      <div className="issue-body">
        <div className="row gap-8 wrap">
          {rank != null && <span className="dim small num">{rank}</span>}
          <span className={cls('tag', lv === 'info' ? '' : lv)}>{SEV_WORD[issue.severity]}</span>
          <span className="tag">{ZONE_LABEL[issue.zone]}</span>
        </div>
        <h3 className="mt-8">{issue.title}</h3>
        <p className="muted mt-4">{issue.detail}</p>
        {fix && <p className="dim small mt-8">Fix: {fix.title} · {fix.time}{fix.proven ? ' · proven to help' : ''}</p>}
      </div>
      {issue.fixId && (
        <button className="btn sm" onClick={toFix}>
          {issue.fixId.startsWith('isp-report') ? 'Make ISP report' : 'Fix'} <ArrowRight size={14} strokeWidth={1.5} />
        </button>
      )}
    </article>
  );
}
