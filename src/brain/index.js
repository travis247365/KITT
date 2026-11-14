// Brain facade: deterministic code first, LLM only for language. Provider = claude-cli (Max plan) or anthropic-api.
import { createClaudeCli, BrainError } from './claude-cli.js';
import { createAnthropicApi } from './anthropic-api.js';
import { log } from '../log.js';

export { BrainError };

export const PERSONA = `You are KITT, the in-car assistant of the owner (Lusaka, Zambia): calm, precise, dry wit, never chatty. You speak through car speakers, so: short sentences, plain words, no markdown, no lists with symbols, no URLs, numbers rounded sensibly, currency as "kwacha" or "dollars". Never invent facts; if data is missing say so in one sentence. Keep answers under 80 words unless asked for detail.`;

export function createBrain({ secrets, config, paths }) {
  const cfg = config.brain || {};
  const models = { fast: 'claude-haiku-5-5', smart: 'claude-sonnet-5-5', best: 'claude-opus-5-5', ...(cfg.models || {}) };
  const apiKey = secrets.KITT_ANTHROPIC_API_KEY || secrets.ANTHROPIC_API_KEY;
  const want = secrets.KITT_BRAIN || cfg.provider || 'auto';
  let provider;
  if (want === 'api' || (want === 'auto' && apiKey && cfg.preferApi)) provider = createAnthropicApi({ apiKey, defaultModel: models.fast, timeoutMs: cfg.timeoutMs });
  else provider = createClaudeCli({ brainDir: paths.brainDir, defaultModel: models.fast, timeoutMs: cfg.timeoutMs || 90000 });
  const fallback = provider.name === 'claude-cli' && apiKey ? createAnthropicApi({ apiKey, defaultModel: models.fast }) : null;

  // The outcome of the last REAL brain call (classify, speak, extract, ask), kept so that health can be answered for free.
  let lastCall = null;   // { at, ok, ms, detail }

  async function complete(opts) {
    const o = { ...opts, model: models[opts.tier] || opts.model || models.fast };
    try { return await provider.complete(o); }
    catch (e) {
      if (fallback && (e.kind === 'rate_limit' || e.kind === 'auth' || e.kind === 'spawn')) {
        log.warn('brain primary failed; using API fallback', { kind: e.kind, err: e.message });
        return fallback.complete(o);
      }
      throw e;
    }
  }

  async function ask(opts) {
    try {
      const r = await complete(opts);
      lastCall = { at: Date.now(), ok: true, ms: r.ms, detail: '' };
      return r;
    } catch (e) {
      lastCall = { at: Date.now(), ok: false, ms: e.ms, detail: `${e.kind || 'error'}: ${e.message}` };
      throw e;
    }
  }

  /** Classify free text into one of the known intents. Returns {skill,intent,slots,confidence}. */
  async function classify(text, catalog, { timeoutMs = 45000 } = {}) {
    const schema = { type: 'object', properties: { skill: { type: 'string' }, intent: { type: 'string' }, slots: { type: 'object', additionalProperties: { type: 'string' } }, confidence: { type: 'number' } }, required: ['skill', 'intent', 'confidence'] };
    const lines = catalog.map((c) => `- ${c.skill}.${c.name}: ${c.description}${c.examples?.length ? ` (e.g. "${c.examples.slice(0, 2).join('", "')}")` : ''}${c.slots?.length ? ` slots: ${c.slots.join(', ')}` : ''}`).join('\n');
    const system = 'You map a spoken command from a driver to exactly one intent from the catalog. Output JSON only. If nothing fits, use skill "none", intent "unknown", confidence 0. Slots are short strings taken from the utterance.';
    const prompt = `Catalog:\n${lines}\n\nUtterance: "${text}"`;
    const r = await ask({ system, prompt, schema, tier: 'fast', timeoutMs });
    const s = r.structured || safeParse(r.text) || { skill: 'none', intent: 'unknown', confidence: 0 };
    return { skill: s.skill, intent: s.intent, slots: s.slots || {}, confidence: Number(s.confidence) || 0, costUsd: r.costUsd };
  }

  /** Spoken-style summary of arbitrary text/data. */
  async function speak(prompt, { tier = 'fast', maxWords = 80, system = PERSONA } = {}) {
    const r = await ask({ system: `${system}\nHard limit: ${maxWords} words.`, prompt, tier, timeoutMs: 60000 });
    return r.text.trim();
  }

  /** Structured extraction with a JSON schema. */
  async function extract(prompt, schema, { tier = 'fast', system = 'You extract structured data from text. Output JSON only; leave unknown fields out.' } = {}) {
    const r = await ask({ system, prompt, schema, tier, timeoutMs: 60000 });
    return r.structured || safeParse(r.text);
  }

  function ageText(at) {
    const min = Math.round((Date.now() - at) / 60000);
    return min < 1 ? 'just now' : min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
  }

  /**
   * PASSIVE by default: reports the outcome of the last real brain call and spends nothing.
   * It used to run a real `claude -p` completion (cached 10 minutes) on every state fetch, so every polling client cost model tokens
   * about every 10 minutes. `ok: null` means no real call has happened since the hub started: unknown, not down.
   * `health(true)` is the explicit probe and the only path that spends a completion.
   */
  async function health(force = false) {
    if (force) {
      try {
        const r = await ask({ system: 'Reply with exactly: OK', prompt: 'ping', tier: 'fast', timeoutMs: 45000 });
        lastCall = { at: Date.now(), ok: /OK/.test(r.text), ms: r.ms, detail: '' };
      } catch { /* ask() recorded the failure */ }
    }
    if (!lastCall) return { at: 0, ok: null, detail: 'no call since the hub started', provider: provider.name };
    const what = lastCall.ok ? `${provider.name}${lastCall.ms ? ` ${lastCall.ms} ms` : ''}` : lastCall.detail || `${provider.name} gave an unexpected answer`;
    return { at: lastCall.at, ok: lastCall.ok, detail: `${what}, ${ageText(lastCall.at)}`, provider: provider.name };
  }

  return { provider: provider.name, models, ask, classify, speak, extract, health, raw: provider };
}

function safeParse(t) { try { return JSON.parse(String(t).replace(/^```(?:json)?/m, '').replace(/```$/m, '').trim()); } catch { return null; } }
