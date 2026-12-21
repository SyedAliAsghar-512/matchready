import { useSearchParams } from 'react-router';
import { PageHead, Tabs } from '../../components/ui';
import { ReportBuilder } from './ReportBuilder';
import { Complaints } from './Complaints';
import { Evidence } from './Evidence';
import './reports.css';

type Tab = 'build' | 'tickets' | 'evidence';

export function Reports() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'build';
  return (
    <div className="page page-wide">
      <PageHead title="Reports" sub="Turn your measurements into one clear complaint your ISP can act on, and keep track of it until it's fixed." />
      <Tabs<Tab> value={tab} onChange={(t) => setParams({ tab: t })} tabs={[{ id: 'build', label: 'ISP report' }, { id: 'tickets', label: 'Complaint tracker' }, { id: 'evidence', label: 'Evidence mode' }]} />
      {tab === 'build' && <ReportBuilder initialCheck={params.get('check')} initialRequest={params.get('request')} />}
      {tab === 'tickets' && <Complaints />}
      {tab === 'evidence' && <Evidence />}
    </div>
  );
}
