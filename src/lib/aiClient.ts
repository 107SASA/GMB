import Groq from 'groq-sdk';
import OpenAI from 'openai';
import { GROQ_MODEL } from './aiModel.ts';

/**
 * The one chat-completion client every AI feature uses (Dec 2026).
 *
 * Why: Groq's free tier allows 8,000 tokens/minute for openai/gpt-oss-120b —
 * less than one full free report — and Groq's paid tier has been closed to
 * new upgrades for weeks, so reports stalled behind 429s. Gemini (the
 * Google AI key already used for card scanning) is now the primary model;
 * Groq stays as the automatic backup.
 *
 *   AI_PROVIDER=gemini   Gemini first; any Gemini error → the same request to Groq.
 *   AI_PROVIDER=groq     Groq only (the default, and the instant rollback).
 *   AI_MODEL             Gemini model (default gemini-3.8-flash).
 *
 * Call shape is unchanged: client.chat.completions.create(params, options),
 * params written for Groq (model: GROQ_MODEL). For Gemini the model is
 * swapped and token caps get room for Gemini's thinking tokens, which count
 * against max_tokens (a 120-token cap with medium thinking returned 5 words).
 */

export const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

type CreateParams = Record<string, any>;
export interface AiClient {
  chat: { completions: { create(params: CreateParams, options?: Record<string, any>): Promise<any> } };
}

export function geminiKey(): string | null {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  // Same routing as card scanning / image generation: a non-"nb_" key is a Google AI key.
  const nb = process.env.NANOBANANA_API_KEY;
  return nb && !nb.startsWith('nb_') ? nb : null;
}

export function aiProvider(): 'gemini' | 'groq' {
  return (process.env.AI_PROVIDER || '').trim().toLowerCase() === 'gemini' && geminiKey() ? 'gemini' : 'groq';
}

/** Extra token room per thinking level — Gemini counts thinking against the cap. */
const THINKING_ROOM: Record<string, number> = { none: 0, low: 1024, medium: 4096, high: 8192 };
/** Groq-only fields the Gemini endpoint does not accept. */
const GROQ_ONLY = ['user', 'service_tier', 'reasoning_format', 'include_reasoning'];

/** A request written for Groq, rewritten for Gemini's OpenAI-compatible endpoint. Pure. */
export function toGeminiParams(params: CreateParams, model = process.env.AI_MODEL || DEFAULT_GEMINI_MODEL): CreateParams {
  const out: CreateParams = { ...params };
  for (const k of GROQ_ONLY) delete out[k];
  if (!out.model || out.model === GROQ_MODEL || !String(out.model).startsWith('gemini')) out.model = model;
  const effort = String(out.reasoning_effort || 'low').toLowerCase();
  out.reasoning_effort = effort === 'minimal' ? 'low' : effort in THINKING_ROOM ? effort : 'low';
  const room = THINKING_ROOM[out.reasoning_effort];
  if (typeof out.max_completion_tokens === 'number') out.max_completion_tokens += room;
  else if (typeof out.max_tokens === 'number') out.max_tokens += room;
  return out;
}

const clients = new Map<string, any>();
function groqClient(maxRetries?: number): Groq {
  const key = `groq|${maxRetries ?? ''}|${process.env.GROQ_API_KEY ?? ''}|${process.env.GROQ_BASE_URL ?? ''}`;
  if (!clients.has(key)) clients.set(key, new Groq({ apiKey: process.env.GROQ_API_KEY || '', ...(maxRetries != null ? { maxRetries } : {}) }));
  return clients.get(key);
}
function geminiClient(maxRetries?: number): OpenAI {
  const apiKey = geminiKey()!;
  const key = `gemini|${maxRetries ?? ''}|${apiKey}|${process.env.GEMINI_BASE_URL ?? ''}`;
  if (!clients.has(key)) clients.set(key, new OpenAI({ apiKey, baseURL: process.env.GEMINI_BASE_URL || GEMINI_OPENAI_BASE_URL, maxRetries: maxRetries ?? 1 }));
  return clients.get(key);
}

/**
 * Drop-in replacement for `new Groq({ apiKey })`. The provider is read on
 * every call, so a module-level client follows AI_PROVIDER changes.
 */
export function createAiClient(opts: { maxRetries?: number } = {}): AiClient {
  return {
    chat: {
      completions: {
        async create(params: CreateParams, options?: Record<string, any>) {
          if (aiProvider() === 'gemini') {
            try {
              return await geminiClient(opts.maxRetries).chat.completions.create(toGeminiParams(params) as any, options as any);
            } catch (err: any) {
              if (!process.env.GROQ_API_KEY) throw err;
              console.warn(`[ai] Gemini failed (${err?.status ?? err?.code ?? 'error'}: ${String(err?.message || '').slice(0, 120)}) — retrying on Groq`);
            }
          }
          return groqClient(opts.maxRetries).chat.completions.create(params as any, options as any);
        },
      },
    },
  };
}
