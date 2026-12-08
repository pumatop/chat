/**
 * Privacy & Compliance Guard:
 * Detects and blocks Egyptian National IDs (14 digits) and Tax Registration Numbers (9 digits / 3-3-3)
 * in both Western and Arabic-Indic numerals, plus contextual ID patterns.
 */

const ARABIC_INDIC_MAP = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
};

export function normalizeDigits(input) {
  return String(input || '').replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_MAP[ch] || ch);
}

/**
 * Inspects user text for National ID or Tax Registration Number patterns.
 * Returns { blocked: boolean, reason: 'national_id' | 'tax_id' | 'sensitive_id' | null }
 */
export function detectSensitiveTaxOrNationalId(rawText) {
  const text = normalizeDigits(rawText).trim();
  if (!text) {
    return { blocked: false, reason: null };
  }

  // 1. Check for 14-digit National ID (contiguous or separated by spaces/dashes/slashes)
  const nationalIdGrouped = /(?:^|[^\d])\d(?:[-\s/]*\d){13}(?:$|[^\d])/;
  if (nationalIdGrouped.test(text)) {
    // Verify the matched digit run actually has 14 digits (not e.g. phone or two separate short numbers with words)
    const strippedGroups = text.match(/(?:^|[^\d])(\d(?:[-\s/]*\d){13})(?:$|[^\d])/g) || [];
    for (const grp of strippedGroups) {
      const digitsOnly = grp.replace(/\D/g, '');
      if (digitsOnly.length === 14) {
        return { blocked: true, reason: 'national_id' };
      }
    }
  }

  // Also catch long >= 14 contiguous digit runs
  if (/(?:^|[^\d])\d{14,}(?:$|[^\d])/.test(text)) {
    return { blocked: true, reason: 'national_id' };
  }

  // 2. Check for 9-digit Tax Registration Number (XXX-XXX-XXX, XXX XXX XXX, XXX/XXX/XXX, or XXXXXXXXX)
  const taxIdFormatted = /(?:^|[^\d])\d{3}[-\s./]+\d{3}[-\s./]+\d{3}(?:$|[^\d])/;
  if (taxIdFormatted.test(text)) {
    return { blocked: true, reason: 'tax_id' };
  }

  const taxIdContiguous = /(?:^|[^\d])\d{9}(?:$|[^\d])/;
  if (taxIdContiguous.test(text)) {
    return { blocked: true, reason: 'tax_id' };
  }

  // 3. Contextual patterns: explicit mention of National ID / Tax ID followed by 6+ digits
  const contextualNationalId = /(?:الرقم\s*القومي|رقم\s*قومي|بطاقة\s*رقم|رقم\s*البطاقة|national\s*id|nid|ssn)\s*[:#\-]?\s*[\d\-\s]{6,}/i;
  if (contextualNationalId.test(text)) {
    return { blocked: true, reason: 'national_id' };
  }

  const contextualTaxId = /(?:رقم\s*التسجيل\s*الضريبي|رقم\s*تسجيل\s*ضريبي|التسجيل\s*الضريبي|رقم\s*التسجيل|رقم\s*الملف\s*الضريبي|tax\s*registration|tax\s*id|trn|tin)\s*[:#\-]?\s*[\d\-\s]{6,}/i;
  if (contextualTaxId.test(text)) {
    return { blocked: true, reason: 'tax_id' };
  }

  return { blocked: false, reason: null };
}

/**
 * Automatically redacts Egyptian National IDs (14 digits) and Tax Registration Numbers (9 digits)
 * from text extracted via voice, text/PDF files, or OCR images before sending to /api/query.
 */
export function redactSensitiveTaxOrNationalId(rawText, lang = 'ar') {
  const original = String(rawText || '');
  if (!original.trim()) {
    return { redactedText: original, hadPii: false, redactionsCount: 0 };
  }

  const isAr = lang === 'ar';
  const nidMask = isAr ? '[رقم قومي محجوب]' : '[REDACTED NATIONAL ID]';
  const trnMask = isAr ? '[رقم تسجيل ضريبي محجوب]' : '[REDACTED TAX ID]';

  let text = normalizeDigits(original);
  let redactionsCount = 0;

  // 1. Contextual National ID labels + digits
  text = text.replace(
    /((?:الرقم\s*القومي|رقم\s*قومي|بطاقة\s*رقم|رقم\s*البطاقة|national\s*id|nid|ssn)\s*[:#\-]?\s*)[\d\-\s/]{6,}/gi,
    (_, prefix) => {
      redactionsCount += 1;
      return `${prefix}${nidMask}`;
    }
  );

  // 2. Contextual Tax Registration Number labels + digits
  text = text.replace(
    /((?:رقم\s*التسجيل\s*الضريبي|رقم\s*تسجيل\s*ضريبي|التسجيل\s*الضريبي|رقم\s*التسجيل|رقم\s*الملف\s*الضريبي|tax\s*registration|tax\s*id|trn|tin)\s*[:#\-]?\s*)[\d\-\s./]{6,}/gi,
    (_, prefix) => {
      redactionsCount += 1;
      return `${prefix}${trnMask}`;
    }
  );

  // 3. 14+ digit runs (contiguous or grouped)
  text = text.replace(/(^|[^\d])(\d(?:[-\s/]*\d){13,})(?=$|[^\d])/g, (full, lead, digitsPart) => {
    const digitsOnly = digitsPart.replace(/\D/g, '');
    if (digitsOnly.length >= 14) {
      redactionsCount += 1;
      return `${lead}${nidMask}`;
    }
    return full;
  });

  // 4. 9-digit Tax Registration Numbers (XXX-XXX-XXX or XXXXXXXXX)
  text = text.replace(/(^|[^\d])(\d{3}[-\s./]+\d{3}[-\s./]+\d{3})(?=$|[^\d])/g, (_, lead) => {
    redactionsCount += 1;
    return `${lead}${trnMask}`;
  });
  text = text.replace(/(^|[^\d])(\d{9})(?=$|[^\d])/g, (_, lead) => {
    redactionsCount += 1;
    return `${lead}${trnMask}`;
  });

  return {
    redactedText: text,
    hadPii: redactionsCount > 0,
    redactionsCount
  };
}
