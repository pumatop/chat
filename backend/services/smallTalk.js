import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectQueryLanguage, normalizeArabic } from './searchEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONV_BANK_PATH = path.resolve(__dirname, '../data/conversational_replies.json');

let cachedConvBank = null;
function loadConversationalBank() {
  if (cachedConvBank) return cachedConvBank;
  try {
    cachedConvBank = JSON.parse(fs.readFileSync(CONV_BANK_PATH, 'utf8'));
  } catch {
    cachedConvBank = { categories: [] };
  }
  return cachedConvBank;
}

const SPECIFIC_TAX_QUESTION_RE = /(?:كام|بكام|سقف|نسبه|نسب|شروط|شرائح|شريحه|ميعاد|مواعيد|امتي|متي|ازاي|كيف|ما\s+هي|ما\s+هو|قانون\s*\d+|ماده\s*\d+|مستندات|بطاقه\s*مؤقته|قيمه\s*مضافه|مقاصه|كارت\s*التميز|فاتوره|ايصال|منازع|فحص|what\s+is|how\s+much|how\s+long|when|rate|threshold|law\s*\d+)/i;

const GREETING_PATTERNS = [
  /(?:^|\s)(?:مرحبا|مرحب|اهلا(?:\s+وسهلا)?(?:\s+بك)?|يا\s*هلا|هلا|السلام\s+عليكم(?:\s+ورحمه\s+الله(?:\s+وبركاته)?)?|وعليكم\s+السلام|ازيك|ازي\s+حضرتك|ازيكم|عامل\s+ايه|عامله\s+ايه|اخبارك(?:\s+ايه)?|صباح\s+الخير|مساء\s+الخير|هاي|الو)(?=$|\s)/g,
  /\b(?:hello|hi|hey|good\s+morning|good\s+afternoon|good\s+evening|how\s+are\s+you|greetings)\b/gi
];

const IDENTITY_PATTERNS = [
  /(?:^|\s)و?(?:انت\s+مين|مين\s+انت|من\s+انت|بتعمل\s+ايه|تقدر\s+تساعدني\s+في\s+ايه|تساعدني\s+في\s+ايه|ايه\s+خدماتك|عرفني\s+بنفسك|وظيفتك\s+ايه|ممكن\s+تساعدني)(?=$|\s)/g,
  /\b(?:who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do|what\s+do\s+you\s+do|how\s+can\s+you\s+help|introduce\s+yourself)\b/gi
];

const THANKS_FAREWELL_PATTERNS = [
  /(?:^|\s)(?:شكرا(?:\s+جزيلا)?|متشكر(?:\s+جدا)?|تسلم(?:\s+ايدك)?|الله\s+يكرمك|جزاك\s+الله\s+خيرا|يعطيك\s+العافيه|الف\s+شكر|مع\s+السلامه|باي|تصبح\s+علي\s+خير|في\s+امان\s+الله)(?=$|\s)/g,
  /\b(?:thanks|thank\s+you(?:\s+very\s+much)?|thx|appreciate\s+it|bye|goodbye|see\s+you|take\s+care)\b/gi
];

const FILLER_NOISE_RE = /(?:^|\s)(?:يا|يا\s+فندم|يا\s+باشا|يا\s+بشمهندس|يا\s+هندسه|حضرتك|لحضرتك|جدا|جزيلا|اوي|خالص|ممكن|لو\s+سمحت|والله|please|there|assistant|bot)(?=$|\s)/gi;

const SUBSTANTIVE_TAX_HINT_RE = /(ضريب|ضرايب|قانون|ماده|تيسير|تسهيل|اقرار|بطاق|مبيعات|حجم\s+اعمال|مليون|قيمه\s+مضافه|فاتور|ايصال|منازع|تصالح|غرام|فحص|طعن|قائمه\s+بيضاء|تميز|عقار|دمغه|تسجيل|ترخيص|تراخيص|استيراد|سياره|جمارك|ادفع|عايز\s+اعرف|محتاج\s+اعرف|tax|vat|law|card|deadline|filing|invoice|receipt|audit|appeal|dispute|sme|customs|import)/i;

/**
 * Detects pure greetings, identity questions, or thanks/farewells.
 * Returns 'greeting' | 'identity' | 'thanks' | null.
 * If the message contains a greeting PLUS an actual tax/domain question
 * (e.g. "مرحباً، عايز أعرف شروط القانون 6"), returns null so normal RAG processes it.
 */
export function detectSmallTalkIntent(rawQuery) {
  const text = String(rawQuery || '').trim();
  if (!text) return null;

  // Reject immediately if there is any substantive domain cue
  const norm = normalizeArabic(text);
  if (!norm || SUBSTANTIVE_TAX_HINT_RE.test(norm)) {
    return null;
  }

  let hasGreeting = false;
  let hasIdentity = false;
  let hasThanks = false;

  let remainder = ` ${norm} `;

  for (const re of IDENTITY_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(remainder)) {
      hasIdentity = true;
      re.lastIndex = 0;
      remainder = remainder.replace(re, ' ');
    }
  }
  for (const re of THANKS_FAREWELL_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(remainder)) {
      hasThanks = true;
      re.lastIndex = 0;
      remainder = remainder.replace(re, ' ');
    }
  }
  for (const re of GREETING_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(remainder)) {
      hasGreeting = true;
      re.lastIndex = 0;
      remainder = remainder.replace(re, ' ');
    }
  }

  if (!hasGreeting && !hasIdentity && !hasThanks) {
    return null;
  }

  // Strip polite fillers and check if anything meaningful remains
  remainder = remainder.replace(FILLER_NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (remainder.length > 0) {
    // Remaining words indicate an actual question mixed with a greeting
    return null;
  }

  if (hasIdentity) return 'identity';
  if (hasThanks && !hasGreeting) return 'thanks';
  if (hasThanks && hasGreeting) return 'thanks';
  return 'greeting';
}

/**
 * Matches short conversational messages against the 10 categories in data/conversational_replies.json.
 * Avoids repeating the last assistant reply from history.
 * Returns null for mixed tax questions or long personal narratives (handled by Dynamic LLM Chitchat).
 */
export function matchConversationalBank({ query, lang = 'ar', history = [] }) {
  const raw = String(query || '').trim();
  const norm = normalizeArabic(raw);
  if (!norm) return null;

  // Never intercept mixed tax questions (e.g. "صباح الخير، أنا خايف من الغرامات، هو سقف مقابل التأخير كام؟")
  if (SPECIFIC_TAX_QUESTION_RE.test(norm)) {
    return null;
  }

  // Long personal narratives (> 8 words) go to Dynamic LLM Chitchat for empathetic tailoring
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length > 8) {
    return null;
  }

  const bank = loadConversationalBank();
  const effectiveLang = detectQueryLanguage(raw, lang === 'en' ? 'en' : 'ar');
  const isAr = effectiveLang === 'ar';

  let lastAssistantReply = '';
  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.role === 'assistant' && history[i]?.content) {
        lastAssistantReply = String(history[i].content).trim();
        break;
      }
    }
  }

  for (const cat of (bank.categories || [])) {
    const triggers = (cat.triggers || []).map(normalizeArabic).filter(Boolean);
    const matched = triggers.some((trig) => (
      norm === trig ||
      ` ${norm} `.includes(` ${trig} `) ||
      (words.length <= 5 && norm.includes(trig))
    ));
    if (!matched) continue;

    const pool = (isAr ? cat.replies_ar : cat.replies_en) || [];
    const filteredPool = pool.length > 1
      ? pool.filter((r) => r.trim() !== lastAssistantReply)
      : pool;
    const chosenPool = filteredPool.length > 0 ? filteredPool : pool;
    const answer = chosenPool[Math.floor(Math.random() * chosenPool.length)] || '';
    const suggestedQuestions = (isAr ? cat.quick_suggestions_ar : cat.quick_suggestions_en) || [];

    return {
      categoryId: cat.id,
      answer,
      suggestedQuestions: suggestedQuestions.slice(0, 3)
    };
  }

  return null;
}

/**
 * Builds a friendly, compliant, non-logged response for pure greetings, identity queries, or thanks/farewell.
 */
export function buildSmallTalkResponse({ intent, query, track = 'external', lang = 'ar', data }) {
  const effectiveLang = detectQueryLanguage(query, lang === 'en' ? 'en' : 'ar');
  const isAr = effectiveLang === 'ar';
  const meta = (data && data.meta) || {};

  const quickStartAr = track === 'internal'
    ? [
      'ما هي المستندات المطلوبة للانضمام للنظام الضريبي المبسط وفق القانون 6 لسنة 2025؟',
      'ما هي شرائح ونسب الضريبة القطعية المبسطة للمشروعات حتى 20 مليون جنيه؟',
      'ما هي المواعيد القانونية لتقديم الإقرار الضريبي السنوي وفق القانون 206 لسنة 2020؟'
    ]
    : [
      'ما هي مميزات النظام الضريبي المبسط للمشروعات حتى 20 مليون جنيه (قانون 6 لسنة 2025)؟',
      'ما هي تيسيرات البطاقة الضريبية المؤقتة لمدة ثمانية أشهر للمستثمرين؟',
      'ما هي مواعيد تقديم الإقرار الضريبي السنوي لضريبة الدخل للأفراد والشركات؟'
    ];

  const quickStartEn = track === 'internal'
    ? [
      'What are the simplified tax rates and incentives under Law No. 6 of 2025 for businesses under EGP 20M?',
      'What are the procedural controls for tax audits and book disregard?',
      'What are the annual income tax return filing deadlines for individuals and corporations?'
    ]
    : [
      'What are the simplified tax rates and incentives under Law No. 6 of 2025 for businesses with annual turnover under 20 million EGP?',
      'How can a foreign investor get a temporary tax card in Egypt, and how long is it valid?',
      'What is the VAT registration threshold in Egypt and when should monthly VAT returns be filed?'
    ];

  let answer = '';
  if (intent === 'thanks') {
    answer = isAr
      ? 'على الرحب والسعة دائماً! يسعدني مساعدتك في أي وقت. إذا كان لديك أي استفسار ضريبي آخر حول التيسيرات الضريبية أو الإقرارات أو القيمة المضافة، لا تتردد في طرحه.'
      : 'You are very welcome! I am glad to help anytime. If you have any further questions about Egyptian tax facilitations, filings, or VAT, feel free to ask.';
  } else if (intent === 'identity') {
    answer = isAr
      ? (track === 'internal'
        ? 'أهلاً بك! أنا المساعد الضريبي الذكي الاسترشادي لمصلحة الضرائب المصرية (المسار الداخلي لخدمة المستثمرين والموظفين). أساعدك في استرجاع القوانين الضريبية السارية، حزمة التيسيرات (2025–2026)، شرائح القانون 6 لسنة 2025، المواعيد القانونية، وضوابط الفحص والطعون بسرعة ودقة. كيف يمكنني مساعدتك اليوم؟'
        : 'أهلاً بك! أنا المساعد الضريبي الذكي الاسترشادي لمصلحة الضرائب المصرية. أساعدك بلغة واضحة ومبسطة في معرفة التيسيرات الضريبية الجديدة (القانون 6 لسنة 2025)، البطاقة الضريبية المؤقتة، مواعيد الإقرارات، وضريبة القيمة المضافة من المصادر الرسمية المعتمدة. تفضل بطرح سؤالك أو اختر من الاقتراحات التالية:')
      : 'Welcome! I am the Smart Advisory Tax Assistant for the Egyptian Tax Authority. I provide clear, source-grounded guidance on the 2025–2026 Tax Facilitation Package (Law No. 6 of 2025), the 8-month temporary tax card, filing deadlines, VAT, and e-invoicing. How can I assist you today?';
  } else {
    answer = isAr
      ? (track === 'internal'
        ? 'أهلاً وسهلاً بك في المساعد الضريبي الذكي لمصلحة الضرائب المصرية (وضع موظف خدمة المستثمرين). يمكنك الاستعلام مباشرةً عن الضوابط، النماذج، المواعيد، وحزمة التيسيرات (2025–2026)، أو اختيار أحد الموضوعات السريعة أدناه:'
        : 'أهلاً وسهلاً بك! أنا المساعد الضريبي الذكي الاسترشادي لمصلحة الضرائب المصرية. يسعدني مساعدتك في الإجابة عن استفساراتك الضريبية بلغة واضحة ومستندة إلى القوانين المعتمدة (مثل تيسيرات القانون 6 لسنة 2025، البطاقة الضريبية المؤقتة، ومواعيد الإقرارات). تفضل بطرح سؤالك أو ابدأ بأحد هذه المواضيع:')
      : 'Hello and welcome! I am the Smart Advisory Tax Assistant for the Egyptian Tax Authority. I can help you with clear, law-grounded guidance on Law No. 6 of 2025 SME facilitations, the temporary tax card, VAT, and filing deadlines. Feel free to ask your question or pick a quick-start topic below:';
  }

  const disclaimer = null;

  return {
    rejected: false,
    matched: false,
    isSmallTalk: true,
    smallTalkType: intent,
    skipAnalytics: true,
    needsEscalation: false,
    matchedLawId: null,
    matchedCategory: null,
    matchedQuestion: null,
    answer,
    internalNote: null,
    deadlineAlert: null,
    isDeadlineExpired: false,
    alternative: null,
    taxEstimate: null,
    conditions: [],
    documents: [],
    steps: [],
    guidanceRoute: null,
    clarifyingQuestions: [],
    handoffSummary: null,
    reference: isAr
      ? 'بوابة مصلحة الضرائب المصرية — خدمة الاسترشاد الضريبي'
      : 'Egyptian Tax Authority Portal — Smart Tax Guidance',
    referenceUrl: 'https://portal.eta.gov.eg/ar/content/aladlt-altryfyt-lmbadrt-alhwafz-w-altshylat-aldrybyt',
    effectiveDate: meta.last_updated || '2026-01-01',
    disclaimer,
    suggestedQuestions: isAr ? quickStartAr : quickStartEn,
    detectedLang: effectiveLang,
    llm: {
      provider: 'smalltalk',
      model: null,
      used: false,
      fallback: false,
      status: `smalltalk_${intent}`,
      statusLabelAr: 'ترحيب ورد تفاعلي فوري',
      statusLabelEn: 'Instant conversational greeting response'
    }
  };
}
