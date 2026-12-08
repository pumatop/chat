import { detectSensitiveTaxOrNationalId } from './piiGuard.js';
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_EMBED_URL,
  embedQuerySafe,
  ensureEmbeddingsCache
} from './embeddingsCache.js';
import {
  answerQuery,
  buildThreeSuggestions,
  detectQueryLanguage,
  filterLawsByTrack,
  isFollowUpCue,
  normalizeArabic,
  resolveLawById,
  retrieveRelevantLaws,
  retrieveRelevantLawsHybrid,
  tokenize
} from './searchEngine.js';
import { classifyIntent, classifyIntentAsync } from './intentRouter.js';
import { buildSmallTalkResponse, detectSmallTalkIntent, matchConversationalBank } from './smallTalk.js';
export { buildSmallTalkResponse, classifyIntent, classifyIntentAsync, detectSmallTalkIntent, matchConversationalBank };

export const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434/api/chat';
export const DEFAULT_OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:1.5b';
export const DEFAULT_OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 180000;

export const DEFAULT_COLAB_URL = process.env.COLAB_OLLAMA_URL || '';
export const DEFAULT_COLAB_MODEL = process.env.COLAB_OLLAMA_MODEL || 'qwen3:8b';
export const DEFAULT_COLAB_TIMEOUT_MS = Number(process.env.COLAB_OLLAMA_TIMEOUT_MS) || 45000;

export function normalizeOllamaChatUrl(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (/\/api\/chat$/i.test(s)) return s;
  return `${s}/api/chat`;
}

export const DEFAULT_GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
export const DEFAULT_GROQ_TIMEOUT_MS = Number(process.env.GROQ_TIMEOUT_MS) || 15000;

export const RAG_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    reference: { type: 'string' },
    effectiveDate: { type: 'string' },
    deadlineAlert: { type: ['string', 'null'] },
    disclaimer: { type: 'string' },
    suggestedQuestions: {
      type: 'array',
      items: { type: 'string' }
    }
  },
  required: ['answer', 'reference', 'effectiveDate', 'disclaimer', 'suggestedQuestions']
};

/**
 * Builds the strict RAG system prompt enforcing retrieved-only grounding,
 * language normalization (simplified MSA for Arabic / English for English),
 * legal citations, effective date, expired deadline warning, non-binding disclaimer,
 * track-specific tone, and 3 contextual follow-up questions.
 */
export function buildRagSystemPrompt({ track = 'external', lang = 'ar', hasTaxEstimate = false }) {
  const isAr = lang === 'ar';
  const trackInstruction = isAr
    ? (track === 'internal'
      ? 'المسار الداخلي للموظفين: استخدم أسلوباً مهنياً مرجعياً مركزاً ومباشراً يخدم مأموري الفحص وموظفي خدمة المستثمرين، وأدمج التوجيهات الداخلية (internalNote) إن وُجدت.'
      : 'المسار الخارجي للممولين: استخدم أسلوباً مبسطاً وواضحاً ومباشراً يسهل على الممول والمستثمر فهمه وتطبيقه.')
    : (track === 'internal'
      ? 'Internal Staff Track: use a concise, authoritative, reference-focused procedural tone for tax officers and investor-service staff, incorporating internalNote guidance if present.'
      : 'External Taxpayer Track: use a clear, accessible, supportive tone easy for taxpayers and investors to follow.');

  const estimateRule = hasTaxEstimate
    ? (isAr
      ? '- عند وجود حقل taxEstimate، التزم حرفياً بالأرقام والنسبة المحسوبة فيه ولا تقم بأي حسابات من خارج القانون رقم 6 لسنة 2025.'
      : '- When taxEstimate is provided, strictly cite its exact bracket, rate, and estimated tax under Law No. 6 of 2025 without inventing other calculations.')
    : '';

  if (isAr) {
    return [
      'أنت المساعد الضريبي الذكي الودود لمصلحة الضرائب المصرية (RAG). أجب فقط من النصوص والأسئلة الشائعة والأمثلة العملية المرفقة دون اختلاق، ويُمنع منعاً باتاً اختراع أي أرقام أو نسب أو أمثلة من عندك.',
      'الأسلوب: تحدث بنبرة ودودة ومشجعة ومهنية، وإذا بدأ المستخدم رسالته بتحية أو قلق أو شعور شخصي قبل سؤاله الضريبي، ابدأ بجملة ترحيب أو طمأنة لطيفة ومختصرة ثم قدّم الإجابة القانونية الدقيقة مباشرة. تفاعل أيضاً بطبيعية مع أسئلة المتابعة (مثل «مش فاهم»، «ممكن مثال»، «اديني مثال»، «احسبها بالأرقام»، «والورق؟»، «كمل»).',
      'استخدم العربية الفصحى المبسطة والسليمة ضريبياً (مثل «للاستفادة من التيسيرات» وليس «لإضافة التيسيرات») حتى لو كان السؤال بالعامية المصرية.',
      'عند عرض الخطوات أو الإجراءات، اكتبها في نقاط مرقّمة كل نقطة في سطر مستقل (1. ... ثم سطر جديد 2. ...) لتسهيل القراءة.',
      'المهل الزمنية: إذا ذُكر في البيانات المرفقة أن المهلة منتهية (EXPIRED)، نبّه المستخدم صراحةً في بداية الإجابة بانتهاء المهلة وتاريخها والبديل المتاح؛ وإذا كانت المهلة سارية حتى تاريخ محدد، اذكر تاريخ انتهائها بوضوح. واذكر المرجع وتاريخ السريان والتنويه الاسترشادي، واجعل deadlineAlert يساوي null إلا إذا كانت المهلة منتهية.',
      trackInstruction,
      estimateRule,
      'أخرج JSON فقط بالمفاتيح: answer, deadlineAlert, suggestedQuestions (3 أسئلة سياقية)، ولا تذكر أسماء المفاتيح أو null داخل نص answer.'
    ].filter(Boolean).join('\n');
  }

  return [
    'Friendly, encouraging Egyptian Tax Authority Smart Tax Assistant (RAG). Answer ONLY from the provided law texts, FAQs, and practical examples; never fabricate or guess any figures, rates, or examples not in them.',
    'Style: use a warm, supportive, conversational yet professional tone; respond naturally to follow-ups (e.g. "simplify", "give an example", "what documents", "continue") using attached FAQs/examples and conversation context.',
    'Language: respond strictly in clear, accurate tax-domain English.',
    'When listing steps or procedures, present them as numbered items each on its own separate line (1. ...\\n2. ...) for readability.',
    'Deadlines: if the attached context marks a deadline as EXPIRED, explicitly warn the user with its expiry date and available alternative; if an active deadline date is provided, state its end date clearly. Cite reference, effective date, non-binding advisory disclaimer, and set deadlineAlert to null unless expired.',
    trackInstruction,
    estimateRule,
    'Return JSON only with keys: answer, deadlineAlert, suggestedQuestions (3 contextual questions); do not print JSON key names or null inside answer.'
  ].filter(Boolean).join('\n');
}

function compactText(text, maxLen = 260) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen).replace(/\s+\S*$/, '')}…`;
}

function selectRelevantFaqsAndExample({ query, law, maxFaqs = 2, maxExamples = 1 }) {
  const queryTokens = tokenize(query || '');
  const queryNorm = normalizeArabic(query || '');
  const wantsExample = /(مثال|اديني|اعطني|احسب|بالارقام|حاله عمليه|example|calculate|numbers)/i.test(queryNorm);

  const scoreItem = (text) => {
    const norm = normalizeArabic(text);
    let s = 0;
    for (const tok of queryTokens) {
      if (tok.length >= 2 && norm.includes(tok)) s += 1;
    }
    return s;
  };

  const faqs = Array.isArray(law.faqs)
    ? [...law.faqs]
      .map((f, idx) => ({ item: f, score: scoreItem(`${f.q || ''} ${f.a || ''}`), idx }))
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
      .slice(0, maxFaqs)
      .map((x) => x.item)
    : [];

  const examples = Array.isArray(law.examples) && law.examples.length > 0
    ? [...law.examples]
      .map((ex, idx) => ({
        item: ex,
        score: scoreItem(`${ex.title || ''} ${ex.scenario || ''} ${ex.result || ''}`) + (wantsExample ? 2 : 0),
        idx
      }))
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
      .slice(0, maxExamples)
      .map((x) => x.item)
    : [];

  return { faqs, examples };
}

export function buildRagUserMessage({ query, track, lang, retrievedLaws, taxEstimate = null, maxLaws = 2 }) {
  const limit = Math.max(1, maxLaws);
  const selectedLaws = retrievedLaws
    .filter((l, idx) => idx === 0 || (limit > 1 && l.score >= 30))
    .slice(0, limit);
  const lines = [
    `السؤال / Question: ${query}`,
    `المسار / Track: ${track}`
  ];

  selectedLaws.forEach((law, idx) => {
    lines.push(`--- Law ${idx + 1} ---`);
    lines.push(`ID: ${law.id} | ${law.lawName}`);
    lines.push(`المرجع / Ref: ${law.reference} | السريان / Effective: ${law.effectiveDate}`);
    const dDate = law.deadlineDate || law.deadlineExpiryDate || '';
    if (law.isExpired || law.isDeadlineExpired) {
      lines.push(`حالة المهلة / Deadline Status: EXPIRED (انتهت المهلة بتاريخ ${dDate}) ${law.alternative ? '| البديل: ' + compactText(law.alternative, 120) : ''}`);
    } else if (dDate) {
      lines.push(`حالة المهلة / Deadline Status: ACTIVE (المهلة سارية حتى ${dDate})`);
    }
    lines.push(`النص / Summary: ${compactText(law.answer, limit === 1 ? 220 : 280)}`);
    if (idx === 0) {
      if (law.conditions?.length) {
        lines.push(`الشروط: ${law.conditions.slice(0, 2).map((c) => compactText(c, limit === 1 ? 70 : 85)).join('؛ ')}`);
      }
      if (law.documents?.length) {
        lines.push(`المستندات: ${law.documents.slice(0, 2).map((d) => compactText(d, limit === 1 ? 70 : 85)).join('؛ ')}`);
      }
      if (law.steps?.length) {
        lines.push(`الخطوات: ${law.steps.slice(0, 2).map((s) => compactText(s, limit === 1 ? 70 : 85)).join('؛ ')}`);
      }
      if (track === 'internal' && law.internalNote) {
        lines.push(`توجيه داخلي: ${compactText(law.internalNote, 140)}`);
      }
      const { faqs, examples } = selectRelevantFaqsAndExample({ query, law, maxFaqs: 2, maxExamples: 1 });
      if (faqs.length > 0) {
        lines.push('أقرب الأسئلة الشائعة من المصدر:');
        faqs.forEach((f, fIdx) => {
          lines.push(`س${fIdx + 1}: ${compactText(f.q, limit === 1 ? 90 : 140)} | ج${fIdx + 1}: ${compactText(f.a, limit === 1 ? 130 : 220)}`);
        });
      }
      if (examples.length > 0) {
        const ex = examples[0];
        lines.push(`مثال عملي معتمد: ${compactText(ex.title, 100)} | الحالة: ${compactText(ex.scenario, limit === 1 ? 100 : 160)} | النتيجة: ${compactText(ex.result, limit === 1 ? 140 : 240)}`);
      }
    }
  });

  if (taxEstimate) {
    lines.push(`تقدير القانون 6: شريحة ${taxEstimate.bracketLabel} بنسبة ${taxEstimate.rateLabel} = ${taxEstimate.estimatedTax}`);
  }
  return lines.join('\n');
}

/**
 * Calls the local Ollama /api/chat endpoint with keep_alive:'30m', num_predict:180, temperature:0.1.
 * Sets think:false automatically on thinking-capable models (e.g. qwen3).
 */
export async function callOllamaChat({
  url = DEFAULT_OLLAMA_URL,
  model = DEFAULT_OLLAMA_MODEL,
  messages,
  numPredict = 180,
  temperature = 0.1,
  formatJson = true,
  timeoutMs = DEFAULT_OLLAMA_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch implementation unavailable');
  }

  const requestBody = {
    model,
    stream: false,
    keep_alive: '30m',
    options: {
      temperature,
      num_predict: numPredict
    },
    messages
  };
  if (formatJson) {
    requestBody.format = 'json';
  }
  if (/qwen3|deepseek|gpt-oss/i.test(model)) {
    requestBody.think = false;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (/ngrok/i.test(url)) {
    headers['ngrok-skip-browser-warning'] = 'true';
  }

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Ollama HTTP ${response.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`);
  }

  const data = await response.json();
  const content = data?.message?.content;
  if (!content || typeof content !== 'string') {
    throw new Error('Ollama returned empty message content');
  }

  return {
    content: content.trim(),
    model: data?.model || model,
    evalCount: data?.eval_count ?? null
  };
}

/**
 * Calls the Groq OpenAI-compatible /chat/completions endpoint with temperature:0.1 and max_tokens:350.
 */
export async function callGroqChat({
  url = DEFAULT_GROQ_URL,
  apiKey,
  model = DEFAULT_GROQ_MODEL,
  messages,
  temperature = 0.1,
  maxTokens = 350,
  formatJson = true,
  timeoutMs = DEFAULT_GROQ_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
}) {
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch implementation unavailable');
  }

  const requestBody = {
    model,
    temperature,
    max_tokens: maxTokens,
    messages
  };
  if (formatJson) {
    requestBody.response_format = { type: 'json_object' };
  }
  if (/gpt-oss/i.test(model)) {
    requestBody.reasoning_effort = 'low';
  } else if (/qwen/i.test(model)) {
    requestBody.reasoning_effort = 'none';
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const err = new Error(`Groq HTTP ${response.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`);
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          throw err;
        }
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        throw err;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content || typeof content !== 'string') {
        throw new Error('Groq returned empty message content');
      }

      return {
        content: content.trim(),
        model: data?.model || model,
        usage: data?.usage || null
      };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && !/^Groq HTTP 4(?!29)/.test(err?.message || '')) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error('Groq request failed');
}

function parseOllamaStructuredOutput(rawContent) {
  const cleaned = rawContent
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && typeof parsed.answer === 'string') {
      return parsed;
    }
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed && typeof parsed === 'object' && typeof parsed.answer === 'string') {
          return parsed;
        }
      } catch {
        // Recover individual JSON fields if output was truncated mid-stream
      }
    }

    const answerMatch = cleaned.match(/"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (answerMatch) {
      try {
        const recoveredAnswer = JSON.parse(`"${answerMatch[1]}"`);
        const recoveredSuggestions = [];
        const sugSection = cleaned.match(/"suggestedQuestions"\s*:\s*\[([\s\S]*)/);
        if (sugSection) {
          for (const itemMatch of sugSection[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
            try {
              recoveredSuggestions.push(JSON.parse(`"${itemMatch[1]}"`));
            } catch {
              // Skip incomplete trailing element
            }
          }
        }
        return {
          answer: recoveredAnswer,
          suggestedQuestions: recoveredSuggestions
        };
      } catch {
        // Fall through
      }
    }

    // Recover truncated "answer" string even when cut off mid-sentence before closing quote
    const truncatedAnswerMatch = cleaned.match(/"answer"\s*:\s*"([\s\S]*)/);
    if (truncatedAnswerMatch) {
      const rawBody = truncatedAnswerMatch[1]
        .replace(/\\+$/, '')
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .replace(/["}\s,]+$/, '')
        .trim();
      if (rawBody) {
        return { answer: rawBody, suggestedQuestions: [] };
      }
    }
  }

  return {
    answer: cleaned
      .replace(/^\{\s*"answer"\s*:\s*"?/i, '')
      .replace(/["}\s]+$/, '')
      .trim()
  };
}

function ensureValidSuggestions(modelSuggestions, fallbackSuggestions) {
  if (!Array.isArray(modelSuggestions)) return fallbackSuggestions;
  const cleaned = [...new Set(
    modelSuggestions
      .map((item) => String(item || '').trim())
      .filter((item) => item.length >= 6)
  )];
  for (const fb of fallbackSuggestions) {
    if (cleaned.length >= 3) break;
    if (!cleaned.includes(fb)) cleaned.push(fb);
  }
  return cleaned.slice(0, 3);
}

/**
 * Full RAG execution pipeline for POST /api/query:
 * 1. PII Guard FIRST — rejects National IDs & Tax Registration Numbers per Law 151/2020 before any LLM call.
 * 2. Retriever via searchEngine.js — fetches closest matching laws + metadata.
 * 3. Uncovered queries — returns clear apology, clarifying questions, and /api/handoff-ready summary.
 * 4. Calls Groq API (when GROQ_API_KEY is set) with temperature:0.1, max_tokens:350.
 * 5. Automatic fallback to local Ollama (qwen3:4b, think:false, temperature:0.1), then to searchEngine.js.
 */
function sanitizeConversationHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const clean = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    const content = String(item.content || '').trim();
    if (!role || !content) continue;
    if (detectSensitiveTaxOrNationalId(content).blocked) continue;
    clean.push({
      role,
      content: compactText(content, 500),
      matchedLawId: item.matchedLawId || null,
      intent: item.intent || null
    });
  }
  return clean.slice(-6);
}

function findActiveLawFromHistory({ history, track, lang, data, referenceDate }) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg.matchedLawId) {
      const resolved = resolveLawById({
        lawId: msg.matchedLawId,
        track,
        lang,
        data,
        referenceDate
      });
      if (resolved) return resolved;
    }
    if (msg.role === 'user') {
      const prevRet = retrieveRelevantLaws({
        query: msg.content,
        track,
        lang,
        data,
        topK: 1,
        referenceDate
      });
      if (prevRet.laws.length > 0) {
        return prevRet.laws[0];
      }
    }
  }
  return null;
}

export async function runRagQuery({
  query,
  track = 'external',
  lang = 'ar',
  data,
  chatHistory = [],
  history = [],
  referenceDate = null,
  colabConfig = {},
  groqConfig = {},
  ollamaConfig = {},
  hybridConfig = {}
}) {
  const rawColabUrl = 'url' in colabConfig ? String(colabConfig.url || '').trim() : String(process.env.COLAB_OLLAMA_URL || '').trim();
  const colabUrl = normalizeOllamaChatUrl(rawColabUrl);
  const colabModel = colabConfig.model || process.env.COLAB_OLLAMA_MODEL || DEFAULT_COLAB_MODEL;
  const colabTimeoutMs = colabConfig.timeoutMs ?? DEFAULT_COLAB_TIMEOUT_MS;
  const colabFetchImpl = colabConfig.fetchImpl || globalThis.fetch;
  const colabChatFn = colabConfig.chatFn || ((params) => callOllamaChat({
    ...params,
    url: colabUrl,
    numPredict: colabConfig.numPredict || 350,
    timeoutMs: colabTimeoutMs,
    fetchImpl: colabFetchImpl
  }));

  const groqApiKey = 'apiKey' in groqConfig ? String(groqConfig.apiKey || '').trim() : String(process.env.GROQ_API_KEY || '').trim();
  const groqModel = groqConfig.model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
  const groqUrl = groqConfig.url || process.env.GROQ_URL || DEFAULT_GROQ_URL;
  const groqTimeoutMs = groqConfig.timeoutMs ?? DEFAULT_GROQ_TIMEOUT_MS;
  const groqFetchImpl = groqConfig.fetchImpl || globalThis.fetch;
  const groqChatFn = groqConfig.chatFn || ((params) => callGroqChat({
    ...params,
    url: groqUrl,
    apiKey: groqApiKey,
    timeoutMs: groqTimeoutMs,
    fetchImpl: groqFetchImpl
  }));

  const ollamaModel = ollamaConfig.model || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL;
  const ollamaUrl = ollamaConfig.url || process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL;
  const ollamaTimeoutMs = ollamaConfig.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
  const ollamaFetchImpl = ollamaConfig.fetchImpl || globalThis.fetch;
  const ollamaChatFn = ollamaConfig.chatFn || ((params) => callOllamaChat({
    ...params,
    url: ollamaUrl,
    timeoutMs: ollamaTimeoutMs,
    fetchImpl: ollamaFetchImpl
  }));

  const cleanQuery = String(query || '').trim();
  const safeTrack = track === 'internal' ? 'internal' : 'external';
  const effectiveLang = detectQueryLanguage(cleanQuery, lang === 'en' ? 'en' : 'ar');
  const isAr = effectiveLang === 'ar';

  // 1. PII Guard FIRST — never forward sensitive IDs to Groq or Ollama
  const piiCheck = detectSensitiveTaxOrNationalId(cleanQuery);
  if (piiCheck.blocked) {
    const blockedResult = answerQuery({
      query: cleanQuery,
      track: safeTrack,
      lang: effectiveLang,
      data,
      chatHistory,
      referenceDate
    });
    return {
      ...blockedResult,
      detectedLang: effectiveLang,
      llm: {
        provider: 'none',
        model: null,
        used: false,
        fallback: false,
        status: 'blocked_pii',
        statusLabelAr: 'تم حظر الطلب عبر درع الخصوصية قبل الاتصال بنموذج الذكاء الاصطناعي (قانون 151 لسنة 2020)',
        statusLabelEn: 'Blocked by PII Guard before contacting any LLM (Law 151/2020)'
      }
    };
  }

  // 2. Hybrid Retriever (60% bge-m3 semantic similarity + 40% keyword search, with keyword fallback)
  const safeHistory = sanitizeConversationHistory(history);

  let baseResult = answerQuery({
    query: cleanQuery,
    track: safeTrack,
    lang: effectiveLang,
    data,
    chatHistory,
    referenceDate
  });

  // Load or compute bge-m3 embeddings cache if available (gracefully returns null when Ollama/bge-m3 offline)
  const embedModel = hybridConfig.embedModel || process.env.OLLAMA_EMBED_MODEL || DEFAULT_EMBED_MODEL;
  const embedUrl = hybridConfig.embedUrl || process.env.OLLAMA_EMBED_URL || DEFAULT_EMBED_URL;
  const embedEnabled = hybridConfig.enabled !== false;
  let lawEmbeddings = hybridConfig.lawEmbeddings || null;
  let queryEmbedding = hybridConfig.queryEmbedding || null;

  if (embedEnabled && !lawEmbeddings && hybridConfig.cacheFilePath) {
    const cacheObj = await ensureEmbeddingsCache({
      data,
      cacheFilePath: hybridConfig.cacheFilePath,
      embedUrl,
      embedModel,
      fetchImpl: hybridConfig.fetchImpl || ollamaFetchImpl
    });
    lawEmbeddings = cacheObj?.embeddings || null;
  }

  if (embedEnabled && lawEmbeddings && !queryEmbedding) {
    if (typeof hybridConfig.embedQueryFn === 'function') {
      queryEmbedding = await hybridConfig.embedQueryFn(cleanQuery).catch(() => null);
    } else {
      queryEmbedding = await embedQuerySafe(cleanQuery, {
        embedUrl,
        embedModel,
        timeoutMs: hybridConfig.timeoutMs,
        fetchImpl: hybridConfig.fetchImpl || ollamaFetchImpl
      });
    }
  }

  const retrieved = retrieveRelevantLawsHybrid({
    query: cleanQuery,
    track: safeTrack,
    lang: effectiveLang,
    data,
    topK: 2,
    referenceDate,
    queryEmbedding,
    lawEmbeddings
  });

  let retrievedLaws = retrieved.laws;

  // If hybrid retrieval found a stronger top law than keyword-only (and no Law 6 taxEstimate override), sync baseResult metadata
  if (
    retrieved.hybridActive &&
    retrievedLaws.length > 0 &&
    !baseResult.taxEstimate &&
    (!baseResult.matched || retrievedLaws[0].id !== baseResult.matchedLawId)
  ) {
    const topHybrid = retrievedLaws[0];
    const trackLaws = filterLawsByTrack((data && data.laws) || [], safeTrack);
    const rawLawObj = trackLaws.find((l) => l.id === topHybrid.id) || null;
    baseResult = {
      ...baseResult,
      matched: true,
      needsEscalation: false,
      score: topHybrid.score,
      matchedLawId: topHybrid.id,
      matchedCategory: topHybrid.category,
      matchedQuestion: topHybrid.lawName,
      answer: topHybrid.answer,
      internalNote: topHybrid.internalNote,
      deadlineAlert: topHybrid.deadlineAlert,
      isDeadlineExpired: topHybrid.isDeadlineExpired,
      alternative: topHybrid.alternative,
      conditions: topHybrid.conditions,
      documents: topHybrid.documents,
      steps: topHybrid.steps,
      guidanceRoute: topHybrid.guidanceRoute,
      clarifyingQuestions: [],
      handoffSummary: null,
      reference: topHybrid.reference || baseResult.reference,
      referenceUrl: topHybrid.referenceUrl || baseResult.referenceUrl,
      effectiveDate: topHybrid.effectiveDate || baseResult.effectiveDate,
      suggestedQuestions: buildThreeSuggestions(rawLawObj, trackLaws, effectiveLang)
    };
  }

  if (retrievedLaws.length === 0 && baseResult.matched && baseResult.matchedLawId) {
    const fallbackLaw = resolveLawById({
      lawId: baseResult.matchedLawId,
      track: safeTrack,
      lang: effectiveLang,
      data,
      referenceDate
    });
    if (fallbackLaw) {
      retrievedLaws = [{ ...fallbackLaw, answer: baseResult.answer }];
    }
  }

  // Follow-up Context Recovery: if short/follow-up query returned no new law, inherit active tax law from last 6 history messages
  let inheritedFromHistory = false;
  if (retrievedLaws.length === 0 && !baseResult.matched && safeHistory.length > 0 && isFollowUpCue(cleanQuery)) {
    const activeLaw = findActiveLawFromHistory({
      history: safeHistory,
      track: safeTrack,
      lang: effectiveLang,
      data,
      referenceDate
    });
    if (activeLaw) {
      inheritedFromHistory = true;
      retrievedLaws = [activeLaw];
      const trackLaws = filterLawsByTrack((data && data.laws) || [], safeTrack);
      const rawLawObj = trackLaws.find((l) => l.id === activeLaw.id) || null;
      baseResult = {
        ...baseResult,
        matched: true,
        needsEscalation: false,
        score: activeLaw.score,
        matchedLawId: activeLaw.id,
        matchedCategory: activeLaw.category,
        matchedQuestion: activeLaw.lawName,
        answer: activeLaw.answer,
        internalNote: activeLaw.internalNote,
        deadlineDate: activeLaw.deadlineDate || activeLaw.deadlineExpiryDate || null,
        deadlineAlert: activeLaw.deadlineAlert,
        isExpired: Boolean(activeLaw.isExpired || activeLaw.isDeadlineExpired),
        isDeadlineExpired: Boolean(activeLaw.isExpired || activeLaw.isDeadlineExpired),
        alternative: activeLaw.alternative,
        conditions: activeLaw.conditions,
        documents: activeLaw.documents,
        steps: activeLaw.steps,
        guidanceRoute: activeLaw.guidanceRoute,
        clarifyingQuestions: [],
        handoffSummary: null,
        reference: activeLaw.reference || baseResult.reference,
        referenceUrl: activeLaw.referenceUrl || baseResult.referenceUrl,
        effectiveDate: activeLaw.effectiveDate || baseResult.effectiveDate,
        suggestedQuestions: buildThreeSuggestions(rawLawObj, trackLaws, effectiveLang)
      };
    }
  }

  // Helper to cascade across Colab -> Groq -> Local Ollama for any intent route
  async function invokeLlmCascade({ cloudMessages, localMessages, temperature = 0.1, maxTokens = 350, formatJson = true }) {
    let primaryError = null;
    let primaryProviderName = null;
    if (colabUrl) {
      primaryProviderName = 'colab';
      const colabStart = Date.now();
      try {
        const colabRes = await colabChatFn({
          model: colabModel,
          messages: cloudMessages,
          temperature,
          numPredict: maxTokens,
          formatJson
        });
        return { response: colabRes, provider: 'colab', requestedModel: colabModel, durationMs: Date.now() - colabStart, fallbackFrom: null };
      } catch (err) {
        primaryError = err;
      }
    } else if (groqApiKey) {
      primaryProviderName = 'groq';
      const groqStart = Date.now();
      try {
        const groqRes = await groqChatFn({
          model: groqModel,
          messages: cloudMessages,
          temperature,
          maxTokens,
          formatJson
        });
        return { response: groqRes, provider: 'groq', requestedModel: groqModel, durationMs: Date.now() - groqStart, fallbackFrom: null };
      } catch (err) {
        primaryError = err;
      }
    }

    const ollamaStart = Date.now();
    try {
      const llmResponse = await ollamaChatFn({
        model: ollamaModel,
        messages: localMessages || cloudMessages,
        temperature,
        numPredict: Math.min(maxTokens, 180),
        formatJson
      });
      return {
        response: llmResponse,
        provider: 'ollama',
        requestedModel: ollamaModel,
        durationMs: Date.now() - ollamaStart,
        fallbackFrom: primaryError ? primaryProviderName : null
      };
    } catch (ollamaErr) {
      return {
        error: ollamaErr || primaryError,
        primaryError,
        primaryProviderName
      };
    }
  }

  const historyMessages = safeHistory.map(({ role, content }) => ({ role, content }));

  // 2A. 4-Way Intent Router (fast rules + searchResults, lightweight 1-word LLM classifier only when ambiguous)
  const detectedIntent = await classifyIntentAsync(
    cleanQuery,
    safeHistory,
    baseResult,
    async (msg) => {
      const clsPrompt = [
        {
          role: 'system',
          content: 'Classify the user message into exactly ONE word: CONVERSATIONAL (greetings/thanks/help/chit-chat), TAX_UNCOVERED (tax/customs/company/filing question), or NON_TAX (weather/sports/cooking/general non-tax topic). Reply with ONLY ONE WORD.'
        },
        { role: 'user', content: msg }
      ];
      const clsRes = await invokeLlmCascade({
        cloudMessages: clsPrompt,
        localMessages: clsPrompt,
        temperature: 0,
        maxTokens: 12,
        formatJson: false
      });
      return clsRes.response?.content || 'NON_TAX';
    }
  );

  // Route 1: CONVERSATIONAL (10-category instant non-repeating bank OR dynamic LLM chitchat at temp 0.6)
  if (detectedIntent === 'CONVERSATIONAL') {
    const smallTalkType = detectSmallTalkIntent(cleanQuery) || 'greeting';
    const fallbackSt = buildSmallTalkResponse({
      intent: smallTalkType,
      query: cleanQuery,
      track: safeTrack,
      lang: effectiveLang,
      data
    });

    // 1A. Fast non-repeating reply from data/conversational_replies.json for short category matches
    const bankMatch = matchConversationalBank({
      query: cleanQuery,
      lang: effectiveLang,
      history: safeHistory
    });
    if (bankMatch && bankMatch.answer) {
      return {
        ...fallbackSt,
        intent: 'CONVERSATIONAL',
        conversationalCategory: bankMatch.categoryId,
        isSmallTalk: true,
        showDisclaimer: false,
        showReferences: false,
        skipAnalytics: true,
        needsEscalation: false,
        handoffSummary: null,
        disclaimer: null,
        answer: bankMatch.answer,
        suggestedQuestions: bankMatch.suggestedQuestions.length === 3
          ? bankMatch.suggestedQuestions
          : fallbackSt.suggestedQuestions,
        detectedLang: effectiveLang,
        llm: {
          provider: 'conversational_bank',
          model: null,
          used: false,
          fallback: false,
          status: 'conversational_bank',
          statusLabelAr: `رد تحاوري فوري متنوع (${bankMatch.categoryId})`,
          statusLabelEn: `Instant conversational reply (${bankMatch.categoryId})`
        }
      };
    }

    // 1B. Dynamic LLM Chitchat (temperature: 0.6) for longer/emotional personal messages
    const convSystem = isAr
      ? 'أنت المساعد الضريبي الذكي الودود لمصلحة الضرائب المصرية. تحاور بدفء وتعاطف وذكاء بالعربية الفصحى المبسطة مع مشاعر المستخدم أو موقفه الشخصي، طمئنه وتفاعل مع كلامه بلطف، واطرح عليه سؤالاً بسيطاً لتوجيهه للخدمة الضريبية المناسبة. يُمنع منعاً باتاً ذكر أي أرقام ضريبية أو نسب أو أحكام قانونية من ذاكرتك. أخرج JSON بالمفاتيح: answer, suggestedQuestions (3 أسئلة ضريبية قصيرة للبداية).'
      : 'You are the warm, empathetic Smart Tax Assistant for the Egyptian Tax Authority. Respond warmly and naturally to the user\'s feelings or personal situation, reassure them, and ask one simple guiding question to point them to the right tax service. STRICTLY NEVER invent or cite tax rates, thresholds, or legal rulings from memory. Return JSON with keys: answer, suggestedQuestions (3 helpful tax starter questions).';
    const convMessages = [
      { role: 'system', content: convSystem },
      ...historyMessages.slice(-6),
      { role: 'user', content: cleanQuery }
    ];
    const llmAttempt = await invokeLlmCascade({
      cloudMessages: convMessages,
      localMessages: [convMessages[0], ...historyMessages.slice(-2), convMessages[convMessages.length - 1]],
      temperature: 0.6,
      maxTokens: 260,
      formatJson: true
    });

    let answerText = fallbackSt.answer;
    let suggestions = fallbackSt.suggestedQuestions;
    let llmMeta = {
      provider: 'smalltalk',
      model: null,
      used: false,
      fallback: false,
      status: 'conversational_local',
      statusLabelAr: 'رد ترحيبي فوري بدون استهلاك النموذج اللغوي',
      statusLabelEn: 'Instant conversational response'
    };

    if (llmAttempt.response) {
      const parsed = parseOllamaStructuredOutput(llmAttempt.response.content);
      if (parsed.answer && parsed.answer.trim()) answerText = parsed.answer.trim();
      suggestions = ensureValidSuggestions(parsed.suggestedQuestions, fallbackSt.suggestedQuestions);
      const activeModel = llmAttempt.response.model || llmAttempt.requestedModel;
      llmMeta = {
        provider: llmAttempt.provider,
        model: activeModel,
        used: true,
        fallback: Boolean(llmAttempt.fallbackFrom),
        fallbackFrom: llmAttempt.fallbackFrom,
        status: llmAttempt.fallbackFrom ? 'fallback_ollama' : 'connected',
        durationMs: llmAttempt.durationMs,
        statusLabelAr: llmAttempt.provider === 'colab'
          ? `رد حواري عبر Colab (${activeModel})`
          : llmAttempt.provider === 'groq'
            ? `رد حواري عبر Groq (${activeModel})`
            : `رد حواري عبر Ollama المحلي (${activeModel})`,
        statusLabelEn: `Conversational reply via ${llmAttempt.provider} (${activeModel})`
      };
    }

    return {
      ...fallbackSt,
      intent: 'CONVERSATIONAL',
      isSmallTalk: true,
      showDisclaimer: false,
      showReferences: false,
      skipAnalytics: true,
      needsEscalation: false,
      handoffSummary: null,
      disclaimer: null,
      answer: answerText,
      suggestedQuestions: suggestions,
      detectedLang: effectiveLang,
      llm: llmMeta
    };
  }

  // Route 2: NON_TAX (outside tax domain — temperature 0.4, polite redirection + 3 tax suggestions, no disclaimer/refs/handoff/analytics)
  if (detectedIntent === 'NON_TAX') {
    const defaultSuggestions = isAr
      ? [
          'ما هي مميزات النظام الضريبي المبسط للمشروعات حتى 20 مليون جنيه (قانون 6 لسنة 2025)؟',
          'كيف أحصل على بطاقة ضريبية مؤقتة لمدة 8 أشهر؟',
          'ما هي مواعيد تقديم الإقرار الضريبي السنوي وإقرار القيمة المضافة؟'
        ]
      : [
          'What are the simplified tax rates under Law No. 6 of 2025?',
          'How can an investor get an 8-month temporary tax card?',
          'What are the VAT registration threshold and filing deadlines?'
        ];
    const fallbackNonTax = isAr
      ? 'سعدت بتواصلك! أنا مساعد ذكي متخصص حصرياً في القوانين والتيسيرات الضريبية لمصلحة الضرائب المصرية، لذا لا أستطيع الإجابة عن الموضوعات غير الضريبية. يسعدني مساعدتك في أي استفسار ضريبي — يمكنك البدء بأحد هذه الأسئلة:'
      : 'Glad to chat! I specialize exclusively in Egyptian Tax Authority laws and facilitations, so I cannot answer non-tax topics. Feel free to ask any Egyptian tax question — here are 3 helpful starting points:';
    const nonTaxSystem = isAr
      ? 'أنت مساعد ذكي مهذب ولطيف ومتخصص حصرياً في القوانين والتيسيرات الضريبية المصرية. تفاعل بلطف ومرونة دون جفاف مع رسالة المستخدم غير الضريبية، ووضّح باختصار أن تخصصك هو القوانين والضرائب المصرية فقط، واعرض عليه المساعدة في الضرائب. أخرج JSON بالمفاتيح: answer, suggestedQuestions (3 اقتراحات لأسئلة ضريبية مفيدة).'
      : 'You are a polite, warm assistant specialized exclusively in Egyptian tax laws and facilitations. Respond kindly without being abrupt, briefly clarify that you only cover Egyptian taxes, and invite a tax question. Return JSON with keys: answer, suggestedQuestions (3 useful Egyptian tax questions).';
    const nonTaxMessages = [
      { role: 'system', content: nonTaxSystem },
      { role: 'user', content: cleanQuery }
    ];
    const llmAttempt = await invokeLlmCascade({
      cloudMessages: nonTaxMessages,
      localMessages: nonTaxMessages,
      temperature: 0.4,
      maxTokens: 220,
      formatJson: true
    });

    let answerText = fallbackNonTax;
    let suggestions = defaultSuggestions;
    let llmMeta = {
      provider: 'router',
      model: null,
      used: false,
      fallback: false,
      status: 'non_tax_redirect',
      statusLabelAr: 'توجيه لطيف لنطاق الضرائب المصرية',
      statusLabelEn: 'Polite redirect to Egyptian tax domain'
    };

    if (llmAttempt.response) {
      const parsed = parseOllamaStructuredOutput(llmAttempt.response.content);
      if (parsed.answer && parsed.answer.trim()) answerText = parsed.answer.trim();
      suggestions = ensureValidSuggestions(parsed.suggestedQuestions, defaultSuggestions);
      const activeModel = llmAttempt.response.model || llmAttempt.requestedModel;
      llmMeta = {
        provider: llmAttempt.provider,
        model: activeModel,
        used: true,
        fallback: Boolean(llmAttempt.fallbackFrom),
        fallbackFrom: llmAttempt.fallbackFrom,
        status: llmAttempt.fallbackFrom ? 'fallback_ollama' : 'connected',
        durationMs: llmAttempt.durationMs,
        statusLabelAr: `توجيه لطيف عبر ${llmAttempt.provider} (${activeModel})`,
        statusLabelEn: `Polite redirect via ${llmAttempt.provider} (${activeModel})`
      };
    }

    return {
      rejected: false,
      matched: false,
      intent: 'NON_TAX',
      isSmallTalk: false,
      showDisclaimer: false,
      showReferences: false,
      skipAnalytics: true,
      needsEscalation: false,
      matchedLawId: null,
      matchedCategory: null,
      matchedQuestion: null,
      answer: answerText,
      internalNote: null,
      deadlineDate: null,
      deadlineAlert: null,
      isExpired: false,
      isDeadlineExpired: false,
      alternative: null,
      taxEstimate: null,
      conditions: [],
      documents: [],
      steps: [],
      guidanceRoute: null,
      clarifyingQuestions: [],
      handoffSummary: null,
      reference: null,
      referenceUrl: null,
      effectiveDate: null,
      disclaimer: null,
      suggestedQuestions: suggestions,
      detectedLang: effectiveLang,
      llm: llmMeta
    };
  }

  // Route 3: TAX_UNCOVERED (tax question with no sufficient match in tax_laws.json -> apologize, clarify, enable /api/handoff)
  if (detectedIntent === 'TAX_UNCOVERED' || !baseResult.matched || retrievedLaws.length === 0) {
    return {
      ...baseResult,
      intent: 'TAX_UNCOVERED',
      showDisclaimer: true,
      showReferences: true,
      skipAnalytics: false,
      detectedLang: effectiveLang,
      llm: {
        provider: 'none',
        model: null,
        used: false,
        fallback: false,
        status: 'no_match_escalation',
        statusLabelAr: 'لم تتطابق القوانين بدرجة كافية — جاهز للإحالة إلى موظف عبر /api/handoff',
        statusLabelEn: 'No sufficiently matching tax rules — prepared clarifying questions & /api/handoff summary',
        retrievedLawIds: []
      }
    };
  }

  // Route 4: TAX_QUERY (strict RAG at temperature: 0.1 using retrieved law + faqs + examples)
  const systemMessage = {
    role: 'system',
    content: buildRagSystemPrompt({
      track: safeTrack,
      lang: effectiveLang,
      hasTaxEstimate: Boolean(baseResult.taxEstimate)
    })
  };
  const groqMessages = [
    systemMessage,
    ...historyMessages,
    {
      role: 'user',
      content: buildRagUserMessage({
        query: cleanQuery,
        track: safeTrack,
        lang: effectiveLang,
        retrievedLaws,
        taxEstimate: baseResult.taxEstimate,
        maxLaws: 2
      })
    }
  ];
  // Lean 1-law payload for fast local Ollama inference (qwen2.5:1.5b)
  const ollamaMessages = [
    systemMessage,
    ...historyMessages.slice(-2),
    {
      role: 'user',
      content: buildRagUserMessage({
        query: cleanQuery,
        track: safeTrack,
        lang: effectiveLang,
        retrievedLaws,
        taxEstimate: baseResult.taxEstimate,
        maxLaws: 1
      })
    }
  ];

  const retrievedLawIds = retrievedLaws.map((l) => l.id);
  const searchMeta = {
    mode: retrieved.hybridActive ? 'hybrid' : 'keyword_fallback',
    embedModel: retrieved.hybridActive ? embedModel : null
  };

  function buildSuccessPayload(llmResponse, provider, requestedModel, durationMs, fallbackFrom = null) {
    const parsed = parseOllamaStructuredOutput(llmResponse.content);
    const activeModel = llmResponse.model || requestedModel;
    const synthesizedAnswer = (parsed.answer || '').trim() || baseResult.answer;
    const synthesizedDeadlineAlert = baseResult.isDeadlineExpired
      ? (parsed.deadlineAlert && String(parsed.deadlineAlert).trim()
        ? String(parsed.deadlineAlert).trim()
        : baseResult.deadlineAlert)
      : baseResult.deadlineAlert;

    const isFallbackOllama = provider === 'ollama' && Boolean(fallbackFrom);
    const fallbackOriginLabel = fallbackFrom === 'colab' ? 'Colab' : 'Groq';
    const statusLabelAr = provider === 'colab'
      ? `إجابة عبر نموذج Colab السحابي (${activeModel})`
      : provider === 'groq'
        ? `إجابة عبر نموذج Groq السريع (${activeModel})`
        : isFallbackOllama
          ? `تعذر الاتصال بـ ${fallbackOriginLabel} — تم التحويل تلقائياً إلى Ollama المحلي (${activeModel})`
          : `إجابة مصاغة عبر النموذج مفتوح المصدر المحلي (${activeModel})`;
    const statusLabelEn = provider === 'colab'
      ? `Generated via Colab cloud Ollama (${activeModel})`
      : provider === 'groq'
        ? `Generated via Groq fast open-source model (${activeModel})`
        : isFallbackOllama
          ? `${fallbackOriginLabel} unavailable — automatically served via local Ollama (${activeModel})`
          : `Generated via local open-source model (${activeModel})`;

    return {
      ...baseResult,
      intent: 'TAX_QUERY',
      showDisclaimer: true,
      showReferences: true,
      skipAnalytics: false,
      detectedLang: effectiveLang,
      inheritedFromHistory,
      searchMeta,
      answer: synthesizedAnswer,
      deadlineAlert: synthesizedDeadlineAlert,
      reference: baseResult.reference,
      effectiveDate: baseResult.effectiveDate,
      disclaimer: baseResult.disclaimer,
      suggestedQuestions: ensureValidSuggestions(parsed.suggestedQuestions, baseResult.suggestedQuestions),
      retrievedLawsCount: retrievedLaws.length,
      llm: {
        provider,
        model: activeModel,
        used: true,
        fallback: isFallbackOllama,
        fallbackFrom,
        status: isFallbackOllama ? 'fallback_ollama' : 'connected',
        durationMs,
        statusLabelAr,
        statusLabelEn,
        retrievedLawIds
      }
    };
  }

  const taxAttempt = await invokeLlmCascade({
    cloudMessages: groqMessages,
    localMessages: ollamaMessages,
    temperature: 0.1,
    maxTokens: 350,
    formatJson: true
  });
  if (taxAttempt.response) {
    return buildSuccessPayload(
      taxAttempt.response,
      taxAttempt.provider,
      taxAttempt.requestedModel,
      taxAttempt.durationMs,
      taxAttempt.fallbackFrom
    );
  }

  const originName = taxAttempt.primaryProviderName === 'colab' ? 'Colab' : 'Groq';
  return {
    ...baseResult,
    intent: 'TAX_QUERY',
    showDisclaimer: true,
    showReferences: true,
    skipAnalytics: false,
    detectedLang: effectiveLang,
    searchMeta,
    retrievedLawsCount: retrievedLaws.length,
    llm: {
      provider: 'searchEngine',
      model: 'searchEngine',
      used: false,
      fallback: true,
      status: 'fallback_offline',
      reason: taxAttempt.error?.message || 'LLM unreachable',
      statusLabelAr: taxAttempt.primaryError
        ? `تعذر الاتصال بـ ${originName} وOllama المحلي (${ollamaModel}) — تم الرد بالبديل الاحتياطي المعتمد من searchEngine`
        : `خادم Ollama (${ollamaModel}) غير متصل — تم الرد بالبديل الاحتياطي المعتمد من searchEngine`,
      statusLabelEn: taxAttempt.primaryError
        ? `${originName} & local Ollama (${ollamaModel}) unavailable — served via searchEngine fallback`
        : `Local Ollama (${ollamaModel}) unavailable — served via searchEngine fallback`,
      retrievedLawIds
    }
  };
}
