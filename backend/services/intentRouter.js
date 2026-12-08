import { isFollowUpCue, normalizeArabic } from './searchEngine.js';
import { detectSmallTalkIntent, matchConversationalBank } from './smallTalk.js';

const CONVERSATIONAL_HELP_RE = /(?:عايز\s*ابد[أا]\s*منين|ابد[أا]\s*منين|تساعدني\s*ف[يا]\s*ايه|بتعمل\s*ايه|كيف\s*استخدم|ازاي\s*استخدم|ما\s*هو\s*دورك|دردشه|متوتر|قلقان|خايف|تايه|مش\s*فاهم\s*اي\s*حاجه|where\s*do\s*i\s*start|how\s*to\s*use|what\s*can\s*you\s*do|help\s*me\s*start|overwhelmed|stressed)/i;

const SPECIFIC_TAX_QUERY_RE = /(?:كام|بكام|سقف|نسبه|نسب|شروط|شرائح|شريحه|ميعاد|مواعيد|امتي|متي|ازاي|كيف|قانون\s*\d+|ماده\s*\d+|مستندات|بطاقه\s*مؤقته|قيمه\s*مضافه|مقاصه|كارت\s*التميز|فاتوره|ايصال|منازع|فحص|حد\s*التسجيل|what\s+is|how\s+much|how\s+long|when|rate|threshold|law\s*\d+)/i;

const TAX_DOMAIN_RE = /(?:ضريب|ضرايب|مأمور|مامور|مصلحه|اقرار|فاتور|ايصال|فحص|غرام|مقابل\s*تاخير|تهرب|طعن|تظلم|لجنه|تيسير|تسهيل|قيمه\s*مضافه|دمغه|تصرفات\s*عقار|سجل\s*تجاري|بطاقه\s*ضريبيه|مقاصه|كارت\s*التميز|قائمه\s*بيضاء|شريحه|شرائح|مرتب|اجور|كسب\s*عمل|خصم\s*وتحصيل|جمارك|جمرك|شركه|شركات|استثمار|مستثمر|ممول|مكلف|وعاء|اعفاء|tax|vat|audit|filing|return|invoice|receipt|penalty|dispute|appeal|eta|customs|company|investor)/i;

const NON_TAX_RE = /(?:طقس|جو|حراره|مطر|رياح|كوره|كره|ماتش|مباراه|اهلي|زمالك|رياضه|طبخ|اكله|وصفه|طعام|فيلم|مسلسل|اغنيه|موسيقي|ترفيه|سفر|سياحه|تاريخ|جغرافيا|عاصمه|نكته|weather|forecast|temperature|rain|sport|football|soccer|match|cook|recipe|food|movie|film|music|song|entertainment|travel|joke|capital\s+of)/i;

/**
 * Synchronous rule-based 4-way Intent Classifier:
 * - CONVERSATIONAL: greetings, thanks, farewells, identity, friendly chat, or usage help
 * - TAX_QUERY: matched law in tax_laws.json, or follow-up cue continuing a TAX_QUERY
 * - TAX_UNCOVERED: clearly tax/customs/business-related but no sufficient match in tax_laws.json
 * - NON_TAX: clearly outside tax domain
 */
export function classifyIntent(message, history = [], searchResults = null) {
  const clean = String(message || '').trim();
  const norm = normalizeArabic(clean);

  // 1. Pure greetings / thanks / identity / 10-category bank / emotional conversational without a specific tax question
  if (
    detectSmallTalkIntent(clean) ||
    matchConversationalBank({ query: clean, history }) ||
    (CONVERSATIONAL_HELP_RE.test(norm) && !SPECIFIC_TAX_QUERY_RE.test(norm))
  ) {
    return 'CONVERSATIONAL';
  }

  // 2. Clearly non-tax topic (when no tax domain terms appear)
  if (NON_TAX_RE.test(norm) && !TAX_DOMAIN_RE.test(norm)) {
    return 'NON_TAX';
  }

  // 3. Strong match in tax_laws.json
  if (searchResults && searchResults.matched) {
    return 'TAX_QUERY';
  }

  // 3. Short follow-up cue when previous turn was TAX_QUERY
  if (isFollowUpCue(clean) && Array.isArray(history) && history.length > 0) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const item = history[i];
      if (!item || typeof item !== 'object') continue;
      if (item.intent === 'TAX_QUERY' || item.matchedLawId) {
        return 'TAX_QUERY';
      }
      if (item.intent === 'NON_TAX' || item.intent === 'CONVERSATIONAL') {
        break;
      }
    }
  }

  // 4. Clearly tax-related but uncovered in tax_laws.json
  if (TAX_DOMAIN_RE.test(norm)) {
    return 'TAX_UNCOVERED';
  }

  // 5. Clearly non-tax topic
  if (NON_TAX_RE.test(norm)) {
    return 'NON_TAX';
  }

  return 'AMBIGUOUS';
}

/**
 * Full async Intent Classifier: uses fast rules + searchResults first,
 * and falls back to a lightweight 1-word LLM classification only for ambiguous inputs.
 */
export async function classifyIntentAsync(message, history = [], searchResults = null, llmClassifyFn = null) {
  const ruleResult = classifyIntent(message, history, searchResults);
  if (ruleResult !== 'AMBIGUOUS') {
    return ruleResult;
  }

  if (typeof llmClassifyFn === 'function') {
    try {
      const raw = String(await llmClassifyFn(message) || '').trim().toUpperCase();
      if (raw.includes('CONVERSATIONAL')) return 'CONVERSATIONAL';
      if (raw.includes('TAX_UNCOVERED')) return 'TAX_UNCOVERED';
      if (raw.includes('TAX_QUERY')) return 'TAX_UNCOVERED'; // No searchResults match -> treat as uncovered tax query
      if (raw.includes('NON_TAX')) return 'NON_TAX';
    } catch {
      // Fall through to safe deterministic default
    }
  }

  return 'NON_TAX';
}
