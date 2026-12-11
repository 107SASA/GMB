'use client';

import { Fragment, type ReactNode } from 'react';
import { ExternalLink, Phone, Reply } from 'lucide-react';

export interface PreviewButton {
  type: string;
  text: string;
}

/** WhatsApp's *bold* and _italic_, as React nodes (never raw HTML). */
export function waFormat(text: string): ReactNode {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_)/g);
  return parts.map((p, i) => {
    if (/^\*[^*\n]+\*$/.test(p)) return <strong key={i}>{p.slice(1, -1)}</strong>;
    if (/^_[^_\n]+_$/.test(p)) return <em key={i}>{p.slice(1, -1)}</em>;
    return <Fragment key={i}>{p}</Fragment>;
  });
}

/** Body text with {{variables}} shown as highlighted chips (or their filled values). */
function bodyNodes(body: string, values?: Record<string, string>): ReactNode {
  const parts = body.split(/(\{\{[^{}]{1,40}\}\})/g);
  return parts.map((p, i) => {
    const m = p.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
    if (!m) return <Fragment key={i}>{waFormat(p)}</Fragment>;
    const value = values?.[m[1]];
    return value
      ? <span key={i} className="rounded bg-[#d9fdd3] px-0.5 font-medium">{value}</span>
      : <span key={i} className="rounded bg-amber-100 px-1 text-[12px] font-semibold text-amber-800">{m[1]}</span>;
  });
}

/**
 * How the message will look on the customer's phone — header, body, footer
 * and buttons in a WhatsApp-style bubble.
 */
export default function WaPreview({
  headerText,
  body,
  footerText,
  buttons = [],
  values,
  businessName,
}: {
  headerText?: string;
  body: string;
  footerText?: string;
  buttons?: PreviewButton[];
  values?: Record<string, string>;
  businessName?: string;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-outline-variant shadow-sm">
      <div className="flex items-center gap-2 bg-[#075e54] px-3 py-2 text-white">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/20 text-xs font-bold">{(businessName || 'B').slice(0, 1).toUpperCase()}</span>
        <span className="truncate text-sm font-semibold">{businessName || 'Your business'}</span>
      </div>
      <div className="min-h-[220px] bg-[#efeae2] p-3">
        <div className="max-w-[92%] rounded-lg rounded-tl-none bg-white text-[13px] leading-snug text-[#111b21] shadow-sm">
          <div className="px-2.5 pb-1 pt-2">
            {headerText?.trim() && <p className="mb-1 font-bold">{headerText}</p>}
            <p className="whitespace-pre-wrap break-words">{body.trim() ? bodyNodes(body, values) : <span className="text-gray-400">Your message will show here…</span>}</p>
            {footerText?.trim() && <p className="mt-1 text-[11px] text-gray-500">{footerText}</p>}
            <p className="mt-0.5 text-right text-[10px] text-gray-400">10:30 AM</p>
          </div>
          {buttons.filter((b) => b.text?.trim()).map((b, i) => (
            <div key={i} className="flex items-center justify-center gap-1.5 border-t border-gray-100 py-2 text-[13px] font-medium text-[#00a5f4]">
              {b.type === 'URL' ? <ExternalLink size={13} /> : b.type === 'PHONE_NUMBER' ? <Phone size={13} /> : <Reply size={13} />}
              {b.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
