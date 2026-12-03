// Thin wrapper over Groq's OpenAI-compatible Chat Completions API with pinned model IDs and tolerant JSON parsing.

export const MODELS = {
  quick: process.env.MODEL_QUICK || "openai/gpt-oss-20b",
  default: process.env.MODEL_DEFAULT || "openai/gpt-oss-120b",
  complex: process.env.MODEL_COMPLEX || "openai/gpt-oss-120b",
};
const TEMPERATURE = process.env.TEMPERATURE === undefined ? 0 : Number(process.env.TEMPERATURE);
const MOCK = process.env.MOCK_LLM === "1";
const GROQ_URL = (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "") + "/chat/completions";
const MAX_RETRIES = Number(process.env.RATE_LIMIT_RETRIES ?? 2);
const MAX_WAIT_S = Number(process.env.RATE_LIMIT_MAX_WAIT_S ?? 60);
if (!MOCK && !process.env.GROQ_API_KEY) console.warn("[ai-search] GROQ_API_KEY is not set – AI calls will fail. Set MOCK_LLM=1 to run without a key.");

export function parseJSON(text) {
  const t = String(text || "").trim();
  try { return JSON.parse(t); } catch {}
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const s = Math.min(...["{", "["].map(c => t.indexOf(c)).filter(i => i >= 0));
  const e = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (Number.isFinite(s) && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch {} }
  const err = new Error("The model reply was not valid JSON"); err.code = "invalid_json"; err.raw = t.slice(0, 2000); throw err;
}

/**
 * @param {{system?: string, user: string, tier?: "quick"|"default"|"complex", maxTokens?: number, mock?: () => any}} o
 * @returns {Promise<{json:any, model:string, ms:number, usage:{input_tokens:number, output_tokens:number, cache_read_input_tokens?:number}}>}
 */
export async function completeJSON({ system, user, tier = "default", maxTokens = 4000, mock }) {
  const model = MODELS[tier] || MODELS.default;
  const t0 = Date.now();
  if (MOCK) {
    await new Promise(r => setTimeout(r, 120));
    return { json: mock ? mock(user) : {}, model: model + " (mock)", ms: Date.now() - t0, usage: { input_tokens: 0, output_tokens: 0 } };
  }
  const messages = [{ role: "user", content: user }];
  if (system) messages.unshift({ role: "system", content: system }); // Groq caches repeated prompt prefixes automatically on supported models
  const params = { model, max_tokens: maxTokens, messages };
  // gpt-oss models reason before answering and those tokens count against max_tokens: keep reasoning short and leave headroom.
  if (model.startsWith("openai/gpt-oss")) Object.assign(params, { reasoning_effort: process.env.REASONING_EFFORT || "low", max_tokens: maxTokens + 2000 });
  if (Number.isFinite(TEMPERATURE)) params.temperature = TEMPERATURE;
  // On Groq's per-minute token limit (429), wait the time it asks for and retry, so a burst queues instead of failing.
  let r, res;
  for (let attempt = 0; ; attempt++) {
    r = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.GROQ_API_KEY || ""}` },
      body: JSON.stringify(params),
    });
    res = await r.json().catch(() => ({}));
    const wait = Number(r.headers.get("retry-after")) || 0;
    if (r.status !== 429 || attempt >= MAX_RETRIES || wait > MAX_WAIT_S) break;
    console.warn(`[ai-search] Groq rate limit on ${model}, retrying in ${wait || 5}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
    await new Promise(ok => setTimeout(ok, (wait || 5) * 1000 + 250));
  }
  if (!r.ok) { const err = new Error(res?.error?.message || `Groq API error ${r.status}`); err.status = r.status; throw err; }
  const text = res.choices?.[0]?.message?.content || "";
  const u = res.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  const usage = { input_tokens: (u.prompt_tokens || 0) - cached, output_tokens: u.completion_tokens || 0, cache_read_input_tokens: cached };
  return { json: parseJSON(text), model: res.model || model, ms: Date.now() - t0, usage };
}
