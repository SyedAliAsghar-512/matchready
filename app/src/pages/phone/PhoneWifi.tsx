import { useSearchParams } from 'react-router';
import { PageHead, Tabs } from '../../components/ui';
import { PhoneTest } from './PhoneTest';
import { WifiAnalyzer } from './WifiAnalyzer';
import { Devices } from './Devices';
import { BrandGuides, RouterGuidePanel } from './Guides';
import './phone.css';

type Tab = 'phone' | 'wifi' | 'devices' | 'brands' | 'router';

export function PhoneWifi() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'phone';
  return (
    <div className="page">
      <PageHead title="Phone & Wi-Fi" sub="Most lag spikes start between the phone and the router. Test that link on its own." />
      <Tabs<Tab>
        value={tab}
        onChange={(t) => setParams({ tab: t })}
        tabs={[
          { id: 'phone', label: 'Phone test' },
          { id: 'wifi', label: 'Wi-Fi analyzer' },
          { id: 'devices', label: 'Devices on your network' },
          { id: 'brands', label: 'Phone setup' },
          { id: 'router', label: 'Router guide' },
        ]}
      />
      {tab === 'phone' && <PhoneTest />}
      {tab === 'wifi' && <WifiAnalyzer />}
      {tab === 'devices' && <Devices />}
      {tab === 'brands' && <BrandGuides />}
      {tab === 'router' && <RouterGuidePanel />}
    </div>
  );
}
