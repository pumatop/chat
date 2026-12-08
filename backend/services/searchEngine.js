import { detectSensitiveTaxOrNationalId, normalizeDigits } from './piiGuard.js';
import {
  estimateLaw6Tax,
  extractTurnoverFromQuery,
  isOtherRegimeCalculationQuery
} from './taxCalculator.js';

const ARABIC_STOPWORDS = new Set([
  'ما', 'هي', 'هو', 'هل', 'كيف', 'متي', 'متى', 'اين', 'أين', 'عن', 'في', 'من', 'الي', 'إلى',
  'على', 'مع', 'او', 'أو', 'و', 'ان', 'أن', 'تم', 'يتم', 'كان', 'يكون', 'كل', 'هذا', 'هذه',
  'ذلك', 'تلك', 'كم', 'ماهي', 'ماهو', 'اريد', 'أريد', 'معرفة', 'بشان', 'بشأن', 'حول', 'عند',
  'غير', 'ليس', 'فقط', 'ايضا', 'حيث', 'قد', 'بين', 'خلال', 'بعد', 'قبل', 'لا', 'لم', 'لن',
  // Egyptian colloquial filler stopwords
  'عايز', 'عاوز', 'محتاج', 'ازاي', 'امتي', 'ايه', 'فين', 'عشان', 'علشان', 'بتاع', 'بتاعه',
  'بتوع', 'اللي', 'سمحت', 'لو', 'ممكن', 'يا', 'دلوقتي', 'كده', 'يعني', 'عندي', 'انا', 'احنا',
  'بكام', 'كام', 'حاجة', 'حاجه', 'علي', 'عليا', 'مين', 'ليه', 'النهارده', 'بكره', 'امبارح'
]);

const ENGLISH_STOPWORDS = new Set([
  'what', 'is', 'are', 'the', 'how', 'when', 'where', 'who', 'which', 'a', 'an', 'in', 'on',
  'of', 'for', 'to', 'and', 'or', 'do', 'does', 'can', 'i', 'my', 'me', 'about', 'with', 'by',
  'not', 'no', 'any', 'some', 'from', 'as', 'at', 'be', 'if', 'please', 'tell', 'want'
]);

const GENERIC_DOMAIN_TOKENS = new Set([
  'ضريبه', 'ضرائب', 'الضريبه', 'ضريبي', 'ضريبيه', 'الضريبي', 'الضريبيه',
  'قانون', 'القانون', 'ماده', 'الماده', 'مصلحه', 'المصلحه',
  'tax', 'taxes', 'taxation', 'law', 'laws', 'article', 'egypt', 'egyptian'
]);

// Maps Egyptian colloquial expressions & informal terms to formal tax terminology
const COLLOQUIAL_SYNONYMS = [
  [/ضرايب/g, 'ضريبة ضرائب'],
  [/شرايح/g, 'شرائح'],
  [/اقفل|قفل|اقفلت|اوقف|وقفت شغل|تصفيه|تصفية/g, 'ايقاف توقف غلق الملف النشاط'],
  [/كاشير|ريسيت|بون|نقطة بيع|ماكينه/g, 'ايصال الكتروني نقاط البيع المستهلك'],
  [/سيستم الفواتير|فواتير الكترونيه/g, 'فاتورة الكترونية'],
  [/عفا الله|تصالح|مشاكل قديمه|نزاع|خلاف/g, 'تسوية المنازعات تصالح قانون 5'],
  [/متاخر|متاخرات|علي غرامه|عليا غرامه/g, 'تاخير غرامة مقابل التاخير'],
  [/محل|ورشه|مشروع صغير|مشاريع صغيره|اقل من 20|عشرين مليون/g, 'مشروعات صغيرة 20 مليون قانون 6 مبسط'],
  [/(?:^|\s)(?:مرتب(?:ي|ات|هم)?|القبض|قبض|موظفين)(?=$|\s)/g, 'مرتبات شرائح حد الاعفاء'],
  [/استرداد|استرجاع|فلوس ليا|رصيد داين|رصيد دائن/g, 'رد الضريبة المقاصة المركزية'],
  [/فحصني|لجنه|طعن|تظلم|نموذج 19/g, 'فحص طعن تظلم لجنة داخلية'],
  [/ميعاد|امتي اقدم/g, 'مواعيد تقديم'],
  [/اسجل|نسجل|تسجيل/g, 'تسجيل حد التسجيل'],
  [/(?:ال)?قانون(?:\s+رقم)?\s*6(?![0-9])/g, 'قانون 6 2025 نظام مبسط 20 مليون']
];

export function normalizeArabic(text) {
  return normalizeDigits(text)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}\s%]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function expandColloquialText(normText) {
  let expanded = normText;
  for (const [pattern, replacement] of COLLOQUIAL_SYNONYMS) {
    pattern.lastIndex = 0;
    if (pattern.test(normText)) {
      expanded += ` ${normalizeArabic(replacement)}`;
    }
  }
  return expanded.trim();
}

export function tokenize(text) {
  const norm = expandColloquialText(normalizeArabic(text));
  if (!norm) return [];
  const rawTokens = norm.split(' ').filter(Boolean);
  const tokens = [];

  for (const tok of rawTokens) {
    if (ARABIC_STOPWORDS.has(tok) || ENGLISH_STOPWORDS.has(tok)) continue;
    tokens.push(tok);
    if (/^[\u0600-\u06FF]{4,}$/.test(tok)) {
      let stripped = tok;
      if (stripped.startsWith('وال') || stripped.startsWith('بال') || stripped.startsWith('كال') || stripped.startsWith('فال')) {
        stripped = stripped.slice(3);
      } else if (stripped.startsWith('ال') || stripped.startsWith('لل')) {
        stripped = stripped.slice(2);
      }
      if (stripped.length >= 2 && stripped !== tok) {
        tokens.push(stripped);
      }
    }
  }
  return [...new Set(tokens)];
}

export function filterLawsByTrack(laws, track) {
  if (!Array.isArray(laws)) return [];
  if (track === 'all') return laws;
  return laws.filter((law) => law.track === track || law.track === 'both');
}

export function detectQueryLanguage(query, fallbackLang = 'ar') {
  const text = String(query || '');
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[A-Za-z]/.test(text)) return 'en';
  return fallbackLang === 'en' ? 'en' : 'ar';
}

export const MIN_MATCH_SCORE = 16;

function evaluateLawDeadline(law, isAr, todayIso) {
  const deadlineDate = law.deadline_date || law.deadline_expiry_date || null;
  const isExpired = Boolean(deadlineDate && deadlineDate < todayIso);
  let deadlineAlert = (isAr ? law.deadline_alert_ar : law.deadline_alert_en) || null;
  if (isExpired && !deadlineAlert) {
    deadlineAlert = isAr
      ? `تنبيه انتهاء المهلة: انتهت مهلة هذا التيسير بتاريخ ${deadlineDate}.`
      : `Deadline Expiry Alert: The deadline for this facilitation expired on ${deadlineDate}.`;
  } else if (!isExpired && deadlineDate && !deadlineAlert) {
    deadlineAlert = isAr
      ? `مهلة الاستفادة من هذا التيسير سارية حتى تاريخ ${deadlineDate}.`
      : `This facilitation remains open until ${deadlineDate}.`;
  }
  return {
    deadlineDate,
    isExpired,
    isDeadlineExpired: isExpired,
    deadlineAlert
  };
}

function scoreLaw(law, queryNorm, queryTokens) {
  const qAr = normalizeArabic(law.question_ar || '');
  const qEn = normalizeArabic(law.question_en || '');
  const aAr = normalizeArabic(law.answer_ar || '');
  const aEn = normalizeArabic(law.answer_en || '');
  const refAr = normalizeArabic(law.reference_ar || '');
  const refEn = normalizeArabic(law.reference_en || '');
  const kwAr = (law.keywords_ar || []).map(normalizeArabic);
  const kwEn = (law.keywords_en || []).map(normalizeArabic);
  const allKw = [...kwAr, ...kwEn];
  const faqsQText = normalizeArabic((law.faqs || []).map((f) => f.q || '').join(' '));
  const faqsAText = normalizeArabic((law.faqs || []).map((f) => f.a || '').join(' '));
  const examplesText = normalizeArabic(
    (law.examples || []).map((ex) => `${ex.title || ''} ${ex.scenario || ''} ${ex.result || ''}`).join(' ')
  );

  let score = 0;

  if (queryNorm && (qAr === queryNorm || qEn === queryNorm)) {
    score += 120;
  } else if (queryNorm.length >= 6 && (qAr.includes(queryNorm) || qEn.includes(queryNorm))) {
    score += 65;
  } else if (queryNorm.length >= 10 && faqsQText.includes(queryNorm)) {
    score += 45;
  }

  for (const kw of allKw) {
    if (!kw) continue;
    if (queryNorm.includes(kw)) {
      score += kw.length >= 5 ? 24 : 14;
    }
  }

  let primaryHits = 0;
  let specificHits = 0;
  const specificTokens = queryTokens.filter((t) => !GENERIC_DOMAIN_TOKENS.has(t));

  for (const tok of queryTokens) {
    if (tok.length < 2) continue;
    if (GENERIC_DOMAIN_TOKENS.has(tok)) {
      if (qAr.includes(tok) || qEn.includes(tok)) score += 1;
      continue;
    }

    let hitPrimary = false;
    let hitAny = false;
    if (allKw.some((kw) => kw.includes(tok))) { score += 12; hitPrimary = true; hitAny = true; }
    if (qAr.includes(tok) || qEn.includes(tok)) { score += 10; hitPrimary = true; hitAny = true; }
    if (refAr.includes(tok) || refEn.includes(tok)) { score += 7; hitPrimary = true; hitAny = true; }
    if (faqsQText.includes(tok)) { score += 4; hitAny = true; }
    if (aAr.includes(tok) || aEn.includes(tok)) { score += 4; hitAny = true; }
    if (faqsAText.includes(tok)) { score += 2; hitAny = true; }
    if (examplesText.includes(tok)) { score += 3; hitAny = true; }
    if (hitPrimary) primaryHits += 1;
    if (hitAny) specificHits += 1;
  }

  if (specificTokens.length > 0 && specificHits === 0) {
    return 0;
  }

  if (score > 0 && primaryHits === 0 && score < 20) {
    return 0;
  }

  return score;
}

/**
 * Guarantees exactly 3 context-aware suggested follow-up questions in the target language.
 */
export function buildThreeSuggestions(matchedLaw, trackLaws, lang, queryTokens = []) {
  const isAr = lang === 'ar';
  const primaryList = matchedLaw
    ? (isAr ? matchedLaw.related_questions_ar : matchedLaw.related_questions_en) || []
    : [];
  const currentQuestion = matchedLaw
    ? (isAr ? matchedLaw.question_ar : matchedLaw.question_en)
    : '';

  const suggestions = [];
  const seen = new Set();
  if (currentQuestion) seen.add(normalizeArabic(currentQuestion));

  for (const q of primaryList) {
    const clean = (q || '').trim();
    const norm = normalizeArabic(clean);
    if (clean && !seen.has(norm)) {
      suggestions.push(clean);
      seen.add(norm);
    }
    if (suggestions.length === 3) return suggestions;
  }

  // Context-aware pool: prioritize laws sharing query tokens or same category
  const contextSorted = [...trackLaws].sort((a, b) => {
    const aCat = matchedLaw && a.category === matchedLaw.category ? 1 : 0;
    const bCat = matchedLaw && b.category === matchedLaw.category ? 1 : 0;
    if (bCat !== aCat) return bCat - aCat;
    const aText = normalizeArabic(`${a.question_ar} ${a.question_en}`);
    const bText = normalizeArabic(`${b.question_ar} ${b.question_en}`);
    const aOverlap = queryTokens.filter((t) => aText.includes(t)).length;
    const bOverlap = queryTokens.filter((t) => bText.includes(t)).length;
    return bOverlap - aOverlap;
  });

  for (const law of contextSorted) {
    const q = (isAr ? law.question_ar : law.question_en || '').trim();
    const norm = normalizeArabic(q);
    if (q && !seen.has(norm)) {
      suggestions.push(q);
      seen.add(norm);
    }
    if (suggestions.length === 3) return suggestions;
  }

  const defaultsAr = [
    'ما هي مميزات النظام الضريبي المبسط للمشروعات حتى 20 مليون جنيه (قانون 6 لسنة 2025)؟',
    'ما هي مواعيد تقديم الإقرار الضريبي السنوي لضريبة الدخل للأفراد والشركات؟',
    'ما هو حد التسجيل في ضريبة القيمة المضافة وما هو السعر العام للضريبة؟'
  ];
  const defaultsEn = [
    'What are the benefits of the simplified tax regime up to EGP 20M under Law 6 of 2025?',
    'What are the annual income tax return filing deadlines for individuals and corporations?',
    'What is the VAT registration threshold and the standard VAT rate?'
  ];

  for (const q of isAr ? defaultsAr : defaultsEn) {
    const norm = normalizeArabic(q);
    if (!seen.has(norm)) {
      suggestions.push(q);
      seen.add(norm);
    }
    if (suggestions.length === 3) break;
  }

  return suggestions.slice(0, 3);
}

/**
 * Generates a PII-safe conversation summary for escalation to an Investor Service officer or Call Center.
 */
export function buildHandoffSummary({ query, track = 'external', lang = 'ar', chatHistory = [] }) {
  const isAr = lang === 'ar';
  const safeTopics = (chatHistory || [])
    .filter((entry) => !entry.rejected && entry.displayUserText)
    .slice(-4)
    .map((entry) => entry.displayUserText)
    .filter((txt) => !detectSensitiveTaxOrNationalId(txt).blocked);

  const safeQuery = detectSensitiveTaxOrNationalId(query).blocked
    ? (isAr ? '[تم حجب نص يحتوي على بيانات شخصية]' : '[Redacted PII]')
    : query.trim();

  const trackLabel = track === 'internal'
    ? (isAr ? 'المسار الداخلي — الإدارة العامة لخدمات المستثمرين' : 'Internal Track — Investor Service Staff')
    : (isAr ? 'المسار الخارجي — الممول والمستثمر' : 'External Track — Taxpayer & Investor');

  const linesAr = [
    `المسار: ${trackLabel}`,
    `السؤال غير المغطى حالياً: ${safeQuery}`,
    safeTopics.length ? `سياق المحادثة السابق (${safeTopics.length} رسائل): ${safeTopics.join(' ← ')}` : 'سياق المحادثة: بداية محادثة جديدة',
    'حالة الخصوصية: تم التحقق — خالٍ من الرقم القومي ورقم التسجيل الضريبي (قانون 151 لسنة 2020).'
  ];

  const linesEn = [
    `Track: ${trackLabel}`,
    `Uncovered Inquiry: ${safeQuery}`,
    safeTopics.length ? `Prior Session Context (${safeTopics.length} messages): ${safeTopics.join(' -> ')}` : 'Prior Context: New conversation',
    'Privacy Status: Verified — free of National IDs and Tax Registration Numbers (Law No. 151 of 2020).'
  ];

  return {
    track,
    query: safeQuery,
    priorTopics: safeTopics,
    generatedAt: new Date().toISOString(),
    piiVerifiedClean: true,
    summaryText: (isAr ? linesAr : linesEn).join('\n')
  };
}

/**
 * Resolves a user query against the approved JSON dataset only.
 * Always returns: reference, effectiveDate, disclaimer, and 3 context-aware suggestedQuestions.
 */
export function answerQuery({
  query,
  track = 'external',
  lang = 'ar',
  data,
  chatHistory = [],
  referenceDate = null
}) {
  const isAr = lang === 'ar';
  const meta = (data && data.meta) || {};
  const allLaws = (data && data.laws) || [];
  const trackLaws = filterLawsByTrack(allLaws, track);
  const todayIso = referenceDate || new Date().toISOString().slice(0, 10);

  const defaultReference = isAr
    ? (meta.default_reference_ar || 'قانون الإجراءات الضريبية الموحد رقم 206 لسنة 2020 ولائحته التنفيذية')
    : (meta.default_reference_en || 'Unified Tax Procedures Law No. 206 of 2020 and its Executive Regulations');
  const defaultEffectiveDate = meta.default_effective_date || '2020-10-20';
  const disclaimer = isAr
    ? (meta.disclaimer_ar || 'تنويه هام: هذه الإجابة استرشادية وتوعوية فقط استناداً إلى المصادر الضريبية المعتمدة، ولا تُعد رأياً ملزماً لمصلحة الضرائب المصرية أو فتوى ضريبية.')
    : (meta.disclaimer_en || 'Important Disclaimer: This response is for informational and guidance purposes only based on approved tax sources and does not constitute a binding opinion of the Egyptian Tax Authority or a tax fatwa.');

  // Step 1: Strictly reject National ID or Tax Registration Number (Law 151/2020 & Law 206/2020 Art. 6)
  const piiCheck = detectSensitiveTaxOrNationalId(query);
  if (piiCheck.blocked) {
    const rejectionReasonAr = piiCheck.reason === 'national_id'
      ? 'تم رصد رقم قومي في طلبك.'
      : 'تم رصد رقم تسجيل ضريبي في طلبك.';
    const rejectionReasonEn = piiCheck.reason === 'national_id'
      ? 'A National ID number was detected in your request.'
      : 'A Tax Registration Number was detected in your request.';

    return {
      rejected: true,
      matched: false,
      needsEscalation: false,
      piiReason: piiCheck.reason,
      matchedLawId: null,
      matchedQuestion: null,
      answer: isAr
        ? `تم رفض الطلب التزاماً بقانون حماية البيانات الشخصية رقم 151 لسنة 2020 وأحكام سرية البيانات الضريبية: ${rejectionReasonAr} لا يطلب المساعد الذكي ولا يعالج أي أرقام قومية أو أرقام تسجيل ضريبي. يرجى إعادة صياغة استفسارك بشكل عام دون إدخال أي بيانات شخصية أو تعريفية.`
        : `Request rejected in compliance with Personal Data Protection Law No. 151 of 2020 and tax confidentiality rules: ${rejectionReasonEn} This assistant does not request or process National IDs or Tax Registration Numbers. Please rephrase your question generally without personal identifiers.`,
      internalNote: null,
      deadlineAlert: null,
      isDeadlineExpired: false,
      conditions: [],
      documents: [],
      steps: [],
      guidanceRoute: null,
      clarifyingQuestions: [],
      handoffSummary: null,
      taxEstimate: null,
      alternative: null,
      reference: isAr
        ? 'قانون حماية البيانات الشخصية رقم 151 لسنة 2020 والمادة (6) من قانون الإجراءات الضريبية الموحد رقم 206 لسنة 2020'
        : 'Personal Data Protection Law No. 151 of 2020 & Article (6) of Unified Tax Procedures Law No. 206 of 2020',
      referenceUrl: null,
      effectiveDate: '2020-07-15',
      disclaimer,
      suggestedQuestions: buildThreeSuggestions(null, trackLaws, lang)
    };
  }

  // Step 1B: Advisory Simplified Tax Estimate under Law No. 6 of 2025 (never detailed calculation in other regimes)
  const detectedTurnover = extractTurnoverFromQuery(query);
  const otherRegimeCalc = isOtherRegimeCalculationQuery(query);
  if (detectedTurnover && !otherRegimeCalc) {
    const est = estimateLaw6Tax(detectedTurnover, lang);
    const law6 = trackLaws.find((l) => l.id === 'law-2025-sme-20m') || null;
    const fmt = (n) => Number(n).toLocaleString(isAr ? 'ar-EG' : 'en-US');

    const estAnswer = est.eligible
      ? (isAr
        ? `التقدير الاسترشادي للضريبة المبسطة وفق شرائح القانون رقم 6 لسنة 2025 لحجم أعمال سنوي قدره (${fmt(est.turnover)} جنيه): تقع منشأتك في شريحة (${est.bracketLabel}) بنسبة ضريبية (${est.rateLabel})، وتُقدر الضريبة السنوية الاسترشادية بمبلغ (${fmt(est.estimatedTax)} جنيه تقريباً).`
        : `Advisory simplified tax estimate under Law No. 6 of 2025 for annual turnover of EGP ${fmt(est.turnover)}: your business falls in the (${est.bracketLabel}) bracket at a rate of (${est.rateLabel}), yielding an estimated annual tax of approximately EGP ${fmt(est.estimatedTax)}.`)
      : est.message;

    return {
      rejected: false,
      matched: true,
      needsEscalation: false,
      score: 100,
      matchedLawId: law6 ? law6.id : 'law-2025-sme-20m',
      matchedCategory: 'facilitation_2025',
      matchedQuestion: isAr ? 'التقدير الاسترشادي للضريبة — القانون رقم 6 لسنة 2025' : 'Advisory Tax Estimate — Law No. 6 of 2025',
      answer: estAnswer,
      internalNote: track === 'internal' && law6 ? (isAr ? law6.internal_notes_ar : law6.internal_notes_en) : null,
      deadlineAlert: null,
      isDeadlineExpired: false,
      alternative: null,
      taxEstimate: est,
      conditions: law6 ? ((isAr ? law6.conditions_ar : law6.conditions_en) || []) : [],
      documents: law6 ? ((isAr ? law6.documents_ar : law6.documents_en) || []) : [],
      steps: law6 ? ((isAr ? law6.steps_ar : law6.steps_en) || []) : [],
      guidanceRoute: law6 ? ((isAr ? law6.guidance_route_ar : law6.guidance_route_en) || null) : null,
      clarifyingQuestions: [],
      handoffSummary: null,
      reference: est.reference,
      referenceUrl: est.referenceUrl,
      effectiveDate: est.effectiveDate,
      disclaimer: `${est.notice} ${disclaimer}`,
      suggestedQuestions: buildThreeSuggestions(law6, trackLaws, lang)
    };
  }

  if (otherRegimeCalc) {
    return {
      rejected: false,
      matched: true,
      needsEscalation: false,
      score: 80,
      matchedLawId: 'law-2025-sme-20m',
      matchedCategory: 'facilitation_2025',
      matchedQuestion: isAr ? 'نطاق التقدير الضريبي الاسترشادي المسموح' : 'Permitted Tax Estimation Scope',
      answer: isAr
        ? 'يُسمح في هذا المساعد بتقديم تقدير استرشادي للضريبة فقط في النظام الضريبي المبسط وفق شرائح القانون رقم 6 لسنة 2025 (للمشروعات حتى 20 مليون جنيه)، ولا يُجرى حساب ضريبي تفصيلي في الأنظمة الضريبية الأخرى. يمكنك إدخال رقم الأعمال السنوي للتقدير الاسترشادي تحت القانون 6 لسنة 2025 أو الاستفسار عن قواعد الضريبة المطلوبة.'
        : 'This assistant provides non-binding advisory tax estimates strictly for the simplified SME regime under Law No. 6 of 2025 (turnover up to EGP 20 million). Detailed tax calculation for other regimes is not performed. You can enter your annual turnover for a Law 6/2025 estimate or ask about general rules.',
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
        ? 'القانون رقم 6 لسنة 2025 وضوابط مصلحة الضرائب المصرية'
        : 'Law No. 6 of 2025 & Egyptian Tax Authority Guidelines',
      referenceUrl: 'https://www.eta.gov.eg/sites/default/files/2025-02/law_no.6.of_.2025.pdf',
      effectiveDate: '2025-02-13',
      disclaimer,
      suggestedQuestions: buildThreeSuggestions(null, trackLaws, lang)
    };
  }

  // Step 2: Score candidate laws from approved JSON sources only
  const queryNorm = expandColloquialText(normalizeArabic(query));
  const queryTokens = tokenize(query);

  const ranked = trackLaws
    .map((law) => ({ law, score: scoreLaw(law, queryNorm, queryTokens) }))
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const minScoreThreshold = MIN_MATCH_SCORE;

  if (best && best.score >= minScoreThreshold) {
    const law = best.law;
    const internalNote = track === 'internal'
      ? (isAr ? law.internal_notes_ar : law.internal_notes_en) || null
      : null;

    const deadlineInfo = evaluateLawDeadline(law, isAr, todayIso);

    return {
      rejected: false,
      matched: true,
      needsEscalation: false,
      score: best.score,
      matchedLawId: law.id,
      matchedCategory: law.category,
      matchedQuestion: isAr ? law.question_ar : law.question_en,
      answer: isAr ? law.answer_ar : law.answer_en,
      internalNote,
      deadlineDate: deadlineInfo.deadlineDate,
      deadlineAlert: deadlineInfo.deadlineAlert,
      isExpired: deadlineInfo.isExpired,
      isDeadlineExpired: deadlineInfo.isDeadlineExpired,
      alternative: (isAr ? law.alternative_ar : law.alternative_en) || null,
      taxEstimate: null,
      conditions: (isAr ? law.conditions_ar : law.conditions_en) || [],
      documents: (isAr ? law.documents_ar : law.documents_en) || [],
      steps: (isAr ? law.steps_ar : law.steps_en) || [],
      guidanceRoute: (isAr ? law.guidance_route_ar : law.guidance_route_en) || null,
      clarifyingQuestions: [],
      handoffSummary: null,
      reference: (isAr ? law.reference_ar : law.reference_en) || defaultReference,
      referenceUrl: law.reference_url || null,
      effectiveDate: law.effective_date || defaultEffectiveDate,
      disclaimer,
      suggestedQuestions: buildThreeSuggestions(law, trackLaws, lang, queryTokens)
    };
  }

  // Step 3: Uncovered / Low-confidence query -> Apologize clearly, ask clarifying questions, and prepare Staff Escalation with Summary
  const clarifyingQuestionsAr = [
    'هل استفسارك يتعلق بضريبة الدخل، أم ضريبة القيمة المضافة، أم حزمة التيسيرات (2025–2026)؟',
    'ما طبيعة نشاطك (فردي/مهني، مشروع أقل من 20 مليون جنيه، أم شركة مساهمة/استثمارية)؟',
    'هل تحتاج إلى توضيح حول ميعاد إقرار، تسوية منازعة، أم إجراءات فحص ورد ضريبة؟'
  ];
  const clarifyingQuestionsEn = [
    'Does your inquiry relate to Income Tax, VAT, or the 2025–2026 Tax Facilitation Package?',
    'What is your business profile (sole proprietor/freelancer, SME under EGP 20M, or corporation)?',
    'Are you asking about filing deadlines, dispute settlement, or tax audit/refund procedures?'
  ];

  const handoffSummary = buildHandoffSummary({ query, track, lang, chatHistory });
  const isVagueTaxQuery = (!best || best.score === 0) && /(?:ادفع|اسدد|ابدا|اعمل\s+ايه|how\s+to\s+pay|pay\s+my\s+tax)/i.test(normalizeArabic(query));

  const fallbackAnswerAr = track === 'internal'
    ? 'نعتذر بوضوح؛ هذا الاستفسار غير مغطى بدقة كافية في المصادر الضريبية المعتمدة المحملة حالياً، ولا يمكن تقديم إجابة غير موثقة. يُرجى توضيح تفاصيل الطلب عبر الأسئلة الاستيضاحية أدناه أو إحالة الحالة إلى المختصين بالإدارة العامة لخدمات المستثمرين مع ملخص المحادثة المرفق.'
    : (isVagueTaxQuery
      ? 'يسعدني جداً مساعدتك في سداد ضرائبك ومعرفة الإجراءات الصحيحة! ولأن الإجراءات والمواعيد تختلف حسب نوع الضريبة وحجم النشاط، يهمني توضيح بعض التفاصيل البسيطة من خلال الأسئلة التالية لأوجهك بدقة، كما يمكنك إحالة استفسارك لموظف مختص عبر ملخص المحادثة بالأسفل:'
      : 'نعتذر لك بكل ود؛ تخصصي يقتصر على الاستفسارات الضريبية المعتمدة لدى مصلحة الضرائب المصرية فقط (مثل ضريبة الدخل، القيمة المضافة، وحزمة التيسيرات الضريبية 2025–2026)، ولا يندرج هذا الموضوع ضمن المصادر المتاحة لديّ حالياً. يسعدني مساعدتك في أي سؤال ضريبي آخر، أو يمكنك إحالة استفسارك للموظف المختص عبر ملخص المحادثة المرفق أدناه.');

  const fallbackAnswerEn = track === 'internal'
    ? 'We apologize clearly; this inquiry is not covered with sufficient precision in the currently loaded approved tax sources. Please refine the request using the clarifying questions below or escalate it to a senior Investor Service specialist using the attached conversation summary.'
    : (isVagueTaxQuery
      ? 'I would be happy to help you with paying your taxes and following the right steps! Because filing and payment rules depend on your tax type and business size, please clarify the quick questions below so I can guide you accurately, or use the escalation summary if you prefer speaking with a specialist.'
      : 'I kindly apologize—my expertise is focused strictly on approved Egyptian Tax Authority rules (such as Income Tax, VAT, and the 2025–2026 Tax Facilitation Package), and this topic falls outside my verified tax sources. I would be happy to help with any Egyptian tax question, or you can escalate your inquiry with the prepared conversation summary below.');

  return {
    rejected: false,
    matched: false,
    needsEscalation: true,
    score: best ? best.score : 0,
    matchedLawId: null,
    matchedCategory: null,
    matchedQuestion: null,
    answer: isAr ? fallbackAnswerAr : fallbackAnswerEn,
    internalNote: null,
    deadlineAlert: null,
    isDeadlineExpired: false,
    conditions: [],
    documents: [],
    steps: [],
    guidanceRoute: isAr
      ? 'التوجيه: يمكنك إعادة صياغة السؤال بتحديد نوع الضريبة والنشاط، أو الضغط على زر الإحالة إلى موظف مختص مع ملخص المحادثة.'
      : 'Guidance: Rephrase your question specifying the tax type and business activity, or use the Staff Escalation button with your conversation summary.',
    clarifyingQuestions: isAr ? clarifyingQuestionsAr : clarifyingQuestionsEn,
    handoffSummary,
    taxEstimate: null,
    alternative: null,
    reference: defaultReference,
    referenceUrl: 'https://portal.eta.gov.eg/ar/content/aladlt-altryfyt-lmbadrt-alhwafz-w-altshylat-aldrybyt',
    effectiveDate: defaultEffectiveDate,
    disclaimer,
    suggestedQuestions: buildThreeSuggestions(null, trackLaws, lang, queryTokens)
  };
}

/**
 * Picks 4 featured welcome cards (prioritizing 2025/2026 facilitation laws) for the active track.
 */
export function getWelcomeCards(data, track = 'external', lang = 'ar') {
  const isAr = lang === 'ar';
  const laws = filterLawsByTrack((data && data.laws) || [], track);
  const featured = laws.filter((l) => l.featured_welcome);
  const remaining = laws.filter((l) => !l.featured_welcome);
  const selected = [...featured, ...remaining].slice(0, 4);

  return selected.map((law) => ({
    id: law.id,
    category: law.category,
    question: isAr ? law.question_ar : law.question_en,
    badge: law.category === 'facilitation_2025'
      ? (isAr ? 'تيسيرات 2025–2026' : '2025–2026 Facilitation')
      : (isAr ? 'سؤال شائع' : 'Popular Topic')
  }));
}

/**
 * Retrieves top-K matching laws with full statutory metadata (name, effective date,
 * deadline expiry, conditions, documents, steps) for RAG grounding.
 * Checks PII guard first so sensitive IDs are rejected before any retrieval or LLM call.
 */
export function retrieveRelevantLaws({
  query,
  track = 'external',
  lang = 'ar',
  data,
  topK = 2,
  referenceDate = null
}) {
  const piiCheck = detectSensitiveTaxOrNationalId(query);
  if (piiCheck.blocked) {
    return {
      blocked: true,
      reason: piiCheck.reason,
      lang,
      queryTokens: [],
      laws: []
    };
  }

  const isAr = lang === 'ar';
  const todayIso = referenceDate || new Date().toISOString().slice(0, 10);
  const trackLaws = filterLawsByTrack((data && data.laws) || [], track);
  const queryNorm = expandColloquialText(normalizeArabic(query));
  const queryTokens = tokenize(query);

  const ranked = trackLaws
    .map((law) => ({ law, score: scoreLaw(law, queryNorm, queryTokens) }))
    .filter((entry) => entry.score >= MIN_MATCH_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, topK));

  const laws = ranked.map(({ law, score }) => {
    const deadlineInfo = evaluateLawDeadline(law, isAr, todayIso);

    return {
      id: law.id,
      score,
      category: law.category,
      lawName: isAr ? law.question_ar : law.question_en,
      reference: isAr ? law.reference_ar : law.reference_en,
      referenceUrl: law.reference_url || law.source_url || null,
      effectiveDate: law.effective_date || null,
      deadlineDate: deadlineInfo.deadlineDate,
      deadlineExpiryDate: deadlineInfo.deadlineDate,
      isExpired: deadlineInfo.isExpired,
      isDeadlineExpired: deadlineInfo.isDeadlineExpired,
      deadlineAlert: deadlineInfo.deadlineAlert,
      alternative: (isAr ? law.alternative_ar : law.alternative_en) || null,
      answer: isAr ? law.answer_ar : law.answer_en,
      faqs: law.faqs || [],
      examples: law.examples || [],
      conditions: (isAr ? law.conditions_ar : law.conditions_en) || [],
      documents: (isAr ? law.documents_ar : law.documents_en) || [],
      steps: (isAr ? law.steps_ar : law.steps_en) || [],
      guidanceRoute: (isAr ? law.guidance_route_ar : law.guidance_route_en) || null,
      internalNote: track === 'internal'
        ? ((isAr ? law.internal_notes_ar : law.internal_notes_en) || null)
        : null,
      relatedQuestions: (isAr ? law.related_questions_ar : law.related_questions_en) || []
    };
  });

  return {
    blocked: false,
    reason: null,
    lang,
    queryTokens,
    laws
  };
}

const FOLLOW_UP_CUE_RE = /(?:^|\s)(?:والورق|الورق|والمستندات|مستندات|اوراق|الاوراق|اديني\s*مثال|اعطني\s*مثال|ممكن\s*مثال|مثال|بسطها|بسط|بشكل\s*ابسط|مش\s*فاهم|فهمني|وضح(?:\s*اكتر)?|اشرح(?:\s*اكتر)?|كمل|كمّل|الخطوه\s*الجايه|الخطوة\s*الجاية|بعد\s*كده|وبعدين|تمام|ماشي|طيب|اوكي|ايوه|يعني\s*ايه|لخص|تفاصيل\s*اكتر|اكتر|شروطه|مدته|تكلفته|ورقه|مستنداته|خطواته|example|simplify|explain|clarify|more\s+details|what\s+documents|documents|paperwork|next\s+step|continue|ok|okay|got\s+it|i\s+see|and\s+then)(?=$|\s)/i;

const OFF_DOMAIN_NEW_TOPIC_RE = /(?:سيار|جمارك|استيراد|اوروبا|سفر|تاشير|بنك|قرض|تمريض|مدرس|رياض|كرة|طقس|car|customs|import|europe|travel|visa)/i;

/**
 * Checks whether a short or conversational message is a follow-up to the active tax topic.
 */
export function isFollowUpCue(rawQuery) {
  const norm = normalizeArabic(rawQuery || '');
  if (!norm || OFF_DOMAIN_NEW_TOPIC_RE.test(norm)) return false;
  if (FOLLOW_UP_CUE_RE.test(` ${norm} `)) return true;
  // Very short anaphora follow-up (<= 3 words) containing pronouns referring back to prior law
  const wordCount = norm.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 3 && /(?:ده|دي|عليه|عليها|فيها|منه|منها|كام|ازاي|امتي|it|this|that|how|when|why)/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Resolves a single law object by ID into the standard retrieved-law RAG record shape.
 */
export function resolveLawById({ lawId, track = 'external', lang = 'ar', data, referenceDate = null }) {
  const isAr = lang === 'ar';
  const todayIso = referenceDate || new Date().toISOString().slice(0, 10);
  const trackLaws = filterLawsByTrack((data && data.laws) || [], track);
  const law = trackLaws.find((l) => l.id === lawId);
  if (!law) return null;

  const deadlineInfo = evaluateLawDeadline(law, isAr, todayIso);

  return {
    id: law.id,
    score: 50,
    category: law.category,
    lawName: isAr ? law.question_ar : law.question_en,
    reference: isAr ? law.reference_ar : law.reference_en,
    referenceUrl: law.reference_url || law.source_url || null,
    effectiveDate: law.effective_date || null,
    deadlineDate: deadlineInfo.deadlineDate,
    deadlineExpiryDate: deadlineInfo.deadlineDate,
    isExpired: deadlineInfo.isExpired,
    isDeadlineExpired: deadlineInfo.isDeadlineExpired,
    deadlineAlert: deadlineInfo.deadlineAlert,
    alternative: (isAr ? law.alternative_ar : law.alternative_en) || null,
    answer: isAr ? law.answer_ar : law.answer_en,
    faqs: law.faqs || [],
    examples: law.examples || [],
    conditions: (isAr ? law.conditions_ar : law.conditions_en) || [],
    documents: (isAr ? law.documents_ar : law.documents_en) || [],
    steps: (isAr ? law.steps_ar : law.steps_en) || [],
    guidanceRoute: (isAr ? law.guidance_route_ar : law.guidance_route_en) || null,
    internalNote: track === 'internal'
      ? ((isAr ? law.internal_notes_ar : law.internal_notes_en) || null)
      : null,
    relatedQuestions: (isAr ? law.related_questions_ar : law.related_questions_en) || []
  };
}

/**
 * Computes cosine similarity between two numeric embedding vectors.
 */
export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!denom) return 0;
  return dot / denom;
}

export const HYBRID_SEMANTIC_WEIGHT = 0.6;
export const HYBRID_KEYWORD_WEIGHT = 0.4;
export const HYBRID_MIN_SEMANTIC_SIMILARITY = 0.62;

/**
 * Ranks candidate laws using Hybrid Search (60% bge-m3 cosine similarity + 40% keyword match).
 * Automatically falls back to pure keyword ranking if embeddings are unavailable.
 */
export function hybridRankLaws({
  query,
  track = 'external',
  data,
  queryEmbedding = null,
  lawEmbeddings = null,
  semanticWeight = HYBRID_SEMANTIC_WEIGHT,
  keywordWeight = HYBRID_KEYWORD_WEIGHT
}) {
  const trackLaws = filterLawsByTrack((data && data.laws) || [], track);
  const queryNorm = expandColloquialText(normalizeArabic(query));
  const queryTokens = tokenize(query);
  const isOffDomain = OFF_DOMAIN_NEW_TOPIC_RE.test(normalizeArabic(query || ''));

  const entries = trackLaws.map((law) => {
    const kwScore = scoreLaw(law, queryNorm, queryTokens);
    const vec = lawEmbeddings && lawEmbeddings[law.id];
    const sim = (Array.isArray(queryEmbedding) && Array.isArray(vec))
      ? Math.max(0, cosineSimilarity(queryEmbedding, vec))
      : null;
    return { law, kwScore, sim };
  });

  const hasEmbeddings = Boolean(
    Array.isArray(queryEmbedding) &&
    entries.some((e) => e.sim !== null)
  );

  if (!hasEmbeddings) {
    const ranked = entries
      .map((e) => ({ law: e.law, score: e.kwScore, kwScore: e.kwScore, semanticScore: null }))
      .filter((e) => e.kwScore >= MIN_MATCH_SCORE)
      .sort((a, b) => b.score - a.score);
    return { hybridActive: false, ranked, queryTokens };
  }

  const maxKw = Math.max(45, ...entries.map((e) => e.kwScore));

  const scored = entries
    .map((e) => {
      const kwNorm = Math.min(1, e.kwScore / maxKw);
      const simVal = e.sim ?? 0;
      const combined = ((semanticWeight * simVal) + (keywordWeight * kwNorm)) * 100;
      const passesKeyword = e.kwScore >= MIN_MATCH_SCORE;
      const passesSemantic = !isOffDomain && simVal >= HYBRID_MIN_SEMANTIC_SIMILARITY;
      return {
        law: e.law,
        score: Math.round(combined * 10) / 10,
        kwScore: e.kwScore,
        semanticScore: Math.round(simVal * 1000) / 1000,
        accepted: passesKeyword || passesSemantic
      };
    })
    .filter((e) => e.accepted)
    .sort((a, b) => b.score - a.score);

  return { hybridActive: true, ranked: scored, queryTokens };
}

/**
 * Hybrid version of answerQuery & retrieveRelevantLaws combining 60% semantic similarity + 40% keyword matching.
 * Falls back transparently to keyword-only search if embeddings are missing.
 */
export function retrieveRelevantLawsHybrid({
  query,
  track = 'external',
  lang = 'ar',
  data,
  topK = 2,
  referenceDate = null,
  queryEmbedding = null,
  lawEmbeddings = null
}) {
  const piiCheck = detectSensitiveTaxOrNationalId(query);
  if (piiCheck.blocked) {
    return {
      blocked: true,
      reason: piiCheck.reason,
      lang,
      queryTokens: [],
      hybridActive: false,
      laws: []
    };
  }

  const { hybridActive, ranked, queryTokens } = hybridRankLaws({
    query,
    track,
    data,
    queryEmbedding,
    lawEmbeddings
  });

  const laws = ranked.slice(0, Math.max(1, topK)).map((entry) => {
    const resolved = resolveLawById({
      lawId: entry.law.id,
      track,
      lang,
      data,
      referenceDate
    });
    return {
      ...resolved,
      score: entry.score,
      kwScore: entry.kwScore,
      semanticScore: entry.semanticScore
    };
  });

  return {
    blocked: false,
    reason: null,
    lang,
    queryTokens,
    hybridActive,
    laws
  };
}
