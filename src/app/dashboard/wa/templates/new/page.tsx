import { Suspense } from 'react';
import WaTemplateBuilder from '@/components/wa/WaTemplateBuilder';

export default function WaNewTemplatePage() {
  return (
    <Suspense>
      <WaTemplateBuilder />
    </Suspense>
  );
}
