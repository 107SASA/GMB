import { Suspense } from 'react';
import WaCampaignWizard from '@/components/wa/WaCampaignWizard';

export default function WaNewCampaignPage() {
  return (
    <Suspense>
      <WaCampaignWizard />
    </Suspense>
  );
}
