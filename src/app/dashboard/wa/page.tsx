import { redirect } from 'next/navigation';

export default function WaHome() {
  redirect('/dashboard/wa/inbox');
}
