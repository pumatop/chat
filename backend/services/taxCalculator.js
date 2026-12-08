import { normalizeDigits } from './piiGuard.js';

export const LAW_6_2025_BRACKETS = [
  { maxExclusive: 500_000, rate: 0.004, rateLabel: '0.4%', rangeAr: 'أقل من 500 ألف جنيه', rangeEn: 'Under EGP 500,000' },
  { maxExclusive: 2_000_000, rate: 0.005, rateLabel: '0.5%', rangeAr: 'من 500 ألف حتى أقل من 2 مليون جنيه', rangeEn: 'EGP 500,000 to under 2,000,000' },
  { maxExclusive: 3_000_000, rate: 0.0075, rateLabel: '0.75%', rangeAr: 'من 2 مليون حتى أقل من 3 ملايين جنيه', rangeEn: 'EGP 2,000,000 to under 3,000,000' },
  { maxExclusive: 10_000_000, rate: 0.01, rateLabel: '1.0%', rangeAr: 'من 3 ملايين حتى أقل من 10 ملايين جنيه', rangeEn: 'EGP 3,000,000 to under 10,000,000' },
  { maxInclusive: 20_000_000, rate: 0.015, rateLabel: '1.5%', rangeAr: 'من 10 ملايين حتى 20 مليون جنيه', rangeEn: 'EGP 10,000,000 up to 20,000,000' }
];

export function estimateLaw6Tax(turnoverEgp, lang = 'ar') {
  const isAr = lang === 'ar';
  const amount = Number(turnoverEgp);

  if (!Number.isFinite(amount) || amount <= 0) {
    return { valid: false, eligible: false, exceedsLimit: false };
  }

  if (amount > 20_000_000) {
    return {
      valid: true,
      eligible: false,
      exceedsLimit: true,
      turnover: amount,
      rateLabel: null,
      estimatedTax: null,
      message: isAr
        ? 'يتجاوز حجم الأعمال المدخل (أكثر من 20 مليون جنيه) الحد الأقصى للنظام الضريبي المبسط وفق القانون رقم 6 لسنة 2025. لا يُجرى حساب ضريبي تفصيلي للأنظمة الضريبية الأخرى في هذا المساعد، ويُرجى مراجعة قواعد الضريبة العامة على الدخل أو القيمة المضافة.'
        : 'The entered annual turnover (above EGP 20,000,000) exceeds the Law No. 6 of 2025 simplified regime ceiling. Detailed tax calculation for other regimes is not performed by this assistant; please review standard Income Tax or VAT rules.',
      notice: isAr
        ? 'تنويه: التقدير الاسترشادي متاح فقط لشرائح النظام المبسط وفق القانون رقم 6 لسنة 2025 وغير ملزم للمصلحة.'
        : 'Notice: Advisory estimation applies only to Law No. 6 of 2025 simplified brackets and is non-binding.',
      reference: isAr
        ? 'القانون رقم 6 لسنة 2025 بشأن الحوافز والتيسيرات للمشروعات حتى 20 مليون جنيه'
        : 'Law No. 6 of 2025 on Simplified Regime up to EGP 20M',
      referenceUrl: 'https://www.eta.gov.eg/sites/default/files/2025-02/law_no.6.of_.2025.pdf',
      effectiveDate: '2025-02-13'
    };
  }

  const bracket = LAW_6_2025_BRACKETS.find((b) =>
    b.maxExclusive !== undefined ? amount < b.maxExclusive : amount <= b.maxInclusive
  );

  const estimatedTax = Math.round(amount * bracket.rate * 100) / 100;

  return {
    valid: true,
    eligible: true,
    exceedsLimit: false,
    turnover: amount,
    rate: bracket.rate,
    rateLabel: bracket.rateLabel,
    bracketLabel: isAr ? bracket.rangeAr : bracket.rangeEn,
    estimatedTax,
    notice: isAr
      ? 'تنويه هام: هذا التقدير استرشادي فقط وفق شرائح القانون رقم 6 لسنة 2025 ولا يُعد ربطاً ضريبياً أو فتوى ملزمة لمصلحة الضرائب المصرية.'
      : 'Important Notice: This is a non-binding advisory estimate under Law No. 6 of 2025 brackets and does not constitute an official tax assessment or binding ruling.',
    reference: isAr
      ? 'القانون رقم 6 لسنة 2025 وقرار وزير المالية رقم 420 لسنة 2025'
      : 'Law No. 6 of 2025 & Ministerial Decree No. 420 of 2025',
    referenceUrl: 'https://www.eta.gov.eg/sites/default/files/2025-02/law_no.6.of_.2025.pdf',
    effectiveDate: '2025-02-13'
  };
}

const UPPER_BOUND_PREFIX_RE = /(?:[أإا]قل\s+من|تحت(?:\s+حد)?|لا\s+(?:يتجاوز|يتعدى|يزيد\s+عن|تزيد\s+عن)|(?:ب)?حد\s+[أا]قصى|حت[ىي]|ما\s+دون|under|less\s+than|below|up\s+to|not\s+exceed(?:ing)?|does\s+not\s+exceed|max(?:imum)?|capped\s+at|at\s+most)\s*(?:عن|من|:|=|egp|جنيه)?\s*$/i;

function isPrecededByUpperBound(normText, matchIndex) {
  const lookback = normText.slice(Math.max(0, matchIndex - 42), matchIndex);
  return UPPER_BOUND_PREFIX_RE.test(lookback);
}

/**
 * Extracts annual turnover from a conversational query only when actual turnover/sales
 * intent is detected and the matched number is NOT preceded by an upper-bound phrase
 * (e.g. "أقل من", "تحت", "لا يتجاوز", "حتى", "under", "less than", "up to").
 */
export function extractTurnoverFromQuery(rawQuery) {
  const norm = normalizeDigits(rawQuery || '').toLowerCase();
  const hasCalcIntent = /(حجم\s*(?:ال)?[أا]عمال[ي]?|ايرادات[ي]?|[إا]يرادات[ي]?|مبيعات[ي]?|دخلي|ارباحي|احسب|حساب|تقدير|ضريبتي|الضريب[ةه]\s*كام|بكام|عليه\s*ضريب[ةه]|turnover|revenue|sales|estimate|calculate|how much tax)/i.test(norm);

  if (!hasCalcIntent) return null;

  // Match number with optional decimal and optional unit (million / thousand)
  const unitRegex = /(\d+(?:[.,]\d+)?)\s*(مليون|ملايين|million|m\b|ألف|الف|الاف|آلاف|thousand|k\b)/gi;
  for (const unitMatch of norm.matchAll(unitRegex)) {
    if (isPrecededByUpperBound(norm, unitMatch.index)) continue;
    const base = parseFloat(unitMatch[1].replace(/,/g, ''));
    const unit = unitMatch[2].toLowerCase();
    if (!Number.isFinite(base) || base <= 0) continue;
    if (/مليون|ملايين|million|m/.test(unit)) return Math.round(base * 1_000_000);
    return Math.round(base * 1_000);
  }

  // Match plain numbers (5 to 8 digits or comma-grouped thousands, e.g. 400000 or 1,500,000; avoids years 2020-2026)
  const numRegex = /(?:^|[^\d])(\d{1,3}(?:,\d{3})+|\d{5,8})(?=$|[^\d])/g;
  for (const numMatch of norm.matchAll(numRegex)) {
    const numberStart = numMatch.index + (numMatch[0].length - numMatch[1].length);
    if (isPrecededByUpperBound(norm, numberStart)) continue;
    const val = parseFloat(numMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val >= 10_000) return val;
  }

  return null;
}

export function isOtherRegimeCalculationQuery(rawQuery) {
  const norm = normalizeDigits(rawQuery || '').toLowerCase();
  const wantsCalc = /(احسب|[أا]حسب|حساب|تقدير|calculate|compute|estimate)/i.test(norm);
  const mentionsOtherRegime = /((?:ال)?قيم[ةه]\s*(?:ال)?مضاف[ةه]|(?:ال)?مرتبات|(?:ال)?دمغ[ةه]|توزيعات|(?:ال)?[أا]رباح\s*(?:ال)?ر[أا]سمالي[ةه]|(?:ال)?شركات\s*(?:ال)?كبر[ىي]|vat|payroll|salary|stamp duty|corporate profit)/i.test(norm);
  const mentionsLaw6 = /(قانون\s*6|مبسط|20\s*مليون|law\s*6|simplified)/i.test(norm);
  return wantsCalc && mentionsOtherRegime && !mentionsLaw6;
}
