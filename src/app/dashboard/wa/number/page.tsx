import WaNumberPanel from '@/components/wa/WaNumberPanel';
import WaStandingCard from '@/components/wa/WaStandingCard';
import { WaMetaRules } from '@/components/wa/WaMetaGuide';

export default function WaNumberPage() {
  return (
    <div className="space-y-5">
      <WaNumberPanel />
      {/* Verification + daily limit (shown once a number is connected). */}
      <WaStandingCard />
      <div className="max-w-3xl">
        <WaMetaRules />
      </div>
    </div>
  );
}
