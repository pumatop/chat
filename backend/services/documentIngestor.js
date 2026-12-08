import path from 'node:path';
import { PDFParse } from 'pdf-parse';
import { normalizeDigits } from './piiGuard.js';
import { normalizeArabic, tokenize } from './searchEngine.js';

const ARABIC_MONTHS = {
  'يناير': '01', 'فبراير': '02', 'مارس': '03', 'ابريل': '04', 'أبريل': '04',
  'مايو': '05', 'يونيو': '06', 'يونيه': '06', 'يوليو': '07', 'يوليه': '07', 'يولية': '07',
  'اغسطس': '08', 'أغسطس': '08', 'سبتمبر': '09', 'اكتوبر': '10', 'أكتوبر': '10',
  'نوفمبر': '11', 'ديسمبر': '12'
};

export function cleanExtractedDocumentText(rawText) {
  return normalizeDigits(String(rawText || '').normalize('NFKC'))
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts UTF-8 text from .txt or .pdf buffers.
 * Rejects scanned image-only PDFs that contain no extractable text layer.
 */
export async function extractDocumentText({ originalname = '', mimetype = '', buffer }) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('الملف المرفوع فارغ أو غير صالح.');
    err.statusCode = 400;
    throw err;
  }

  const ext = path.extname(String(originalname || '')).toLowerCase();
  const isTxt = ext === '.txt' || mimetype === 'text/plain';
  const isPdf = ext === '.pdf' || mimetype === 'application/pdf';

  if (!isTxt && !isPdf) {
    const err = new Error('يُسمح فقط برفع ملفات بصيغة .pdf أو .txt.');
    err.statusCode = 400;
    throw err;
  }

  let rawText = '';
  if (isTxt) {
    rawText = buffer.toString('utf8');
  } else {
    const parser = new PDFParse({ data: buffer });
    try {
      const parsed = await parser.getText();
      rawText = parsed?.text || '';
    } finally {
      await parser.destroy().catch(() => null);
    }
  }

  const cleaned = cleanExtractedDocumentText(rawText);
  const nonWsLen = cleaned.replace(/\s+/g, '').length;
  if (nonWsLen < 30) {
    const err = new Error(
      isPdf
        ? 'هذا الـ PDF ممسوح ضوئياً (صور فقط بدون طبقة نصية). يُرجى استخدام ملف PDF نصي أو .txt أو استخراج النص منه عبر OCR في المحادثة.'
        : 'محتوى الملف النصي قصير جداً أو فارغ.'
    );
    err.statusCode = 422;
    throw err;
  }

  return cleaned;
}

function parseArabicOrIsoDate(snippet) {
  const s = normalizeDigits(String(snippet || '').normalize('NFKC'));
  const iso = s.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const dmy = s.match(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const arRe = /(\d{1,2})\s+(يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يونيه|يوليو|يوليه|يولية|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر)\s+(?:سنة\s+)?(20\d{2})/;
  const arM = s.match(arRe);
  if (arM) {
    const month = ARABIC_MONTHS[arM[2]] || '01';
    return `${arM[3]}-${month}-${arM[1].padStart(2, '0')}`;
  }
  return null;
}

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

/**
 * Deterministic Regex Fallback to extract title, effective_date, and deadline_date from legal text.
 */
export function extractMetadataRegex(fullText, fileName = '') {
  const todayIso = new Date().toISOString().slice(0, 10);
  const head = fullText.slice(0, 1800);
  const tail = fullText.slice(-1200);

  let title = '';
  const lawMatch = head.match(/((?:قانون|قرار(?:\s+وزير\s+المالية|\s+رئيس\s+مصلحة\s+الضرائب)?|تعليمات\s+تنفيذية|اللائحة\s+التنفيذية)[^\n]{0,140}?(?:رقم\s*\(?\d+\)?[^\n]{0,100}?)?لسنة\s*\d{4}[^\n]{0,120})/i);
  if (lawMatch) {
    title = lawMatch[1].replace(/\s+/g, ' ').trim();
  } else {
    const firstMeaningful = head.split('\n').map((l) => l.trim()).find((l) => l.length >= 10);
    title = firstMeaningful ? firstMeaningful.slice(0, 140) : path.basename(fileName, path.extname(fileName));
  }

  // Look for effective date near work/publication cues first, then anywhere in head/tail
  const effCueMatch = `${head}\n${tail}`.match(/(?:يعمل\s+به|تاريخ\s+السريان|اعتبار[اً]?\s+من|نشره\s+في\s+الجريدة\s+الرسمية[^\n]{0,40})[^\n]{0,90}/i);
  const effective_date = (effCueMatch && parseArabicOrIsoDate(effCueMatch[0])) ||
    parseArabicOrIsoDate(head) ||
    parseArabicOrIsoDate(tail) ||
    todayIso;

  // Look for deadline date near expiry cues
  const dlCueMatch = `${head}\n${tail}`.match(/(?:تاريخ\s+انتهاء\s+المهلة|تنتهي\s+في|ينتهي\s+في|آخر\s+موعد|مهلة[^\n]{0,40}(?:حتى|تنتهي))[^\n]{0,90}/i);
  const deadline_date = dlCueMatch ? parseArabicOrIsoDate(dlCueMatch[0]) : null;

  return { title, effective_date, deadline_date };
}

/**
 * Extracts { title, effective_date, deadline_date } automatically using LLM (first 1500 + last 1000 chars)
 * with Regex Fallback when LLM is unavailable.
 */
export async function extractMetadataFromText(fullText, fileName = '', llmExtractFn = null) {
  const regexMeta = extractMetadataRegex(fullText, fileName);
  if (typeof llmExtractFn !== 'function') {
    return regexMeta;
  }

  const head = fullText.slice(0, 1500);
  const tail = fullText.length > 1500 ? fullText.slice(-1000) : '';
  const excerpt = tail ? `${head}\n...\n${tail}` : head;

  try {
    const raw = await llmExtractFn(excerpt);
    const cleaned = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);

    return {
      title: (parsed?.title && String(parsed.title).trim()) || regexMeta.title,
      effective_date: isValidIsoDate(parsed?.effective_date) ? parsed.effective_date.trim() : regexMeta.effective_date,
      deadline_date: parsed?.deadline_date === null
        ? null
        : isValidIsoDate(parsed?.deadline_date)
          ? parsed.deadline_date.trim()
          : regexMeta.deadline_date
    };
  } catch {
    return regexMeta;
  }
}

function splitByWordWindow(text, targetWords = 400, overlapWords = 50) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= targetWords) return [words.join(' ')];

  const chunks = [];
  const step = Math.max(50, targetWords - overlapWords);
  for (let start = 0; start < words.length; start += step) {
    const slice = words.slice(start, start + targetWords);
    chunks.push(slice.join(' '));
    if (start + targetWords >= words.length) break;
  }
  return chunks;
}

function inferCategory(text) {
  const s = normalizeArabic(text);
  if (/قيمه\s*مضافه|67\s*لسنه\s*2016/.test(s)) return 'vat';
  if (/فاتوره\s*الكترونيه|ايصال\s*الكتروني/.test(s)) return 'digital';
  if (/دخل|مرتب|91\s*لسنه\s*2005|تصرفات\s*عقاريه/.test(s)) return 'income_tax';
  if (/مشروع\s*صغير|20\s*مليون|152\s*لسنه\s*2020|قانون\s*6/.test(s)) return 'sme';
  if (/تيسير|تسهيل|منازع|عفو|6\s*لسنه\s*2025|5\s*لسنه\s*2025|7\s*لسنه\s*2025/.test(s)) return 'facilitation_2025';
  return 'procedures';
}

/**
 * Smartly splits a long legal document at article boundaries (or ~400-word windows with ~50-word overlap)
 * and maps each chunk into a complete tax_laws.json card.
 */
export function smartChunkLegalText(fullText, metadata) {
  const articleSplitRe = /(?=(?:^|\n)\s*(?:\(\s*)?(?:المادة\s+(?:الأولى|الثانية|الثالثة|الرابعة|الخامسة|السادسة|السابعة|الثامنة|التاسعة|العاشرة|\d+|\(\d+\))|مادة\s*\(?\s*\d+\s*\)?|البند\s*\(?\s*\d+\s*\)?))/g;
  const rawSections = fullText
    .split(articleSplitRe)
    .map((s) => s.trim())
    .filter((s) => s.length >= 25);

  // Merge tiny sections (< 45 words) into the previous section, then sub-chunk long ones (> 400 words)
  const merged = [];
  for (const sec of rawSections.length > 0 ? rawSections : [fullText]) {
    const wc = sec.split(/\s+/).filter(Boolean).length;
    if (merged.length > 0 && wc < 45) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}\n${sec}`;
    } else {
      merged.push(sec);
    }
  }

  const finalChunks = [];
  for (const sec of merged) {
    for (const sub of splitByWordWindow(sec, 400, 50)) {
      if (sub.trim().length >= 25) finalChunks.push(sub.trim());
    }
  }

  const stamp = Date.now();
  const titleTokens = tokenize(metadata.title).slice(0, 6);
  const category = inferCategory(`${metadata.title} ${fullText.slice(0, 600)}`);

  return finalChunks.map((chunkText, idx) => {
    const firstLine = chunkText.split('\n')[0].trim().slice(0, 90);
    const chunkKeywords = [...new Set([...titleTokens, ...tokenize(chunkText).slice(0, 8)])].slice(0, 12);
    const card = {
      id: `doc-${stamp}-chunk-${idx + 1}`,
      track: 'both',
      category,
      featured_welcome: false,
      base_frequency: 1,
      question_ar: `${metadata.title} — ${firstLine}`,
      question_en: `${metadata.title} (Section ${idx + 1})`,
      keywords_ar: chunkKeywords.length > 0 ? chunkKeywords : [metadata.title],
      keywords_en: [metadata.title, `section ${idx + 1}`],
      answer_ar: chunkText,
      answer_en: chunkText,
      reference_ar: metadata.title,
      reference_en: metadata.title,
      source_url: 'https://www.eta.gov.eg',
      effective_date: metadata.effective_date,
      deadline_date: metadata.deadline_date ?? null,
      related_questions_ar: [
        `ما هي أهم أحكام ${metadata.title}؟`,
        `ما هو تاريخ سريان ${metadata.title}؟`,
        'هل توجد مهلة زمنية محددة للاستفادة من هذا القرار؟'
      ],
      related_questions_en: [
        `What are the key rules of ${metadata.title}?`,
        `What is the effective date of ${metadata.title}?`,
        'Is there a specific deadline for this regulation?'
      ],
      faqs: [],
      examples: []
    };
    if (metadata.deadline_date) {
      card.deadline_expiry_date = metadata.deadline_date;
    }
    return card;
  });
}
