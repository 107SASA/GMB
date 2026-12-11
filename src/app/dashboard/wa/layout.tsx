import WaShell from '@/components/wa/WaShell';

/** WhatsApp Marketing area — package check + tabs (components/wa/WaShell.tsx). */
export default function WaLayout({ children }: { children: React.ReactNode }) {
  return <WaShell>{children}</WaShell>;
}
