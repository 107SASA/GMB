import { WaCampaignReport } from '@/components/wa/WaCampaigns';

export default async function WaCampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <WaCampaignReport id={id} />;
}
