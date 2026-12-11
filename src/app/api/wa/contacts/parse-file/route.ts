import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { ImportError, MAX_ROWS, parseSpreadsheet } from '@/lib/spreadsheetImport';
import { COLUMN_ALIASES, makeColumnGetter } from '@/lib/csvColumns';

export const dynamic = 'force-dynamic';

/**
 * Read an uploaded Excel (.xlsx) or CSV of contacts for the import preview.
 * Saves nothing — finds the name / phone / tags columns by their usual
 * headings and returns the rows; the preview then posts to ./import.
 */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    const form = await req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return NextResponse.json({ success: false, error: 'Choose a file to upload.' }, { status: 400 });
    const raw = await parseSpreadsheet(file);
    if (raw.length > MAX_ROWS) {
      return NextResponse.json({ success: false, error: `This file has ${raw.length} rows. Please upload at most ${MAX_ROWS} at a time.` }, { status: 400 });
    }
    const rows = raw.map((r) => {
      const get = makeColumnGetter(r);
      return { name: get(...COLUMN_ALIASES.name), phone: get(...COLUMN_ALIASES.phone), tags: get(...COLUMN_ALIASES.tags) };
    });
    const withPhone = rows.filter((r) => r.phone).length;
    if (!withPhone) {
      return NextResponse.json({ success: false, error: 'No phone number column found. Name the column “Phone” or “Mobile”.' }, { status: 400 });
    }
    return NextResponse.json({ success: true, rows, withPhone });
  } catch (err: any) {
    const message = err instanceof ImportError ? err.message : 'Could not read the file. Please check it and try again.';
    return NextResponse.json({ success: false, error: message }, { status: 400 });
  }
}
