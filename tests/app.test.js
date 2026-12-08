import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectSensitiveTaxOrNationalId, redactSensitiveTaxOrNationalId } from '../backend/services/piiGuard.js';
import {
  answerQuery,
  cosineSimilarity,
  getWelcomeCards,
  hybridRankLaws,
  retrieveRelevantLaws,
  retrieveRelevantLawsHybrid
} from '../backend/services/searchEngine.js';
import { estimateLaw6Tax, extractTurnoverFromQuery } from '../backend/services/taxCalculator.js';
import { classifyIntent, createStaticServer } from '../backend/server.js';
import { ensureEmbeddingsCache } from '../backend/services/embeddingsCache.js';
import { buildRagUserMessage, DEFAULT_OLLAMA_MODEL, runRagQuery } from '../backend/services/ragService.js';
import {
  createInitialAnalytics,
  recordQueryAnalytics,
  getTopFaqs
} from '../frontend/js/analytics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataPath = path.resolve(__dirname, '../backend/data/tax_laws.json');
const dataset = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

test('JSON dataset has valid structure and required fields for every law', () => {
  assert.ok(dataset.meta, 'meta object must exist');
  assert.ok(Array.isArray(dataset.categories) && dataset.categories.length >= 3);
  assert.ok(Array.isArray(dataset.laws) && dataset.laws.length >= 10);

  for (const law of dataset.laws) {
    assert.ok(law.id, 'law.id is required');
    assert.ok(['external', 'internal', 'both'].includes(law.track), `Invalid track on ${law.id}`);
    assert.ok(law.question_ar && law.question_en, `Bilingual questions required on ${law.id}`);
    assert.ok(law.answer_ar && law.answer_en, `Bilingual answers required on ${law.id}`);
    assert.ok(law.reference_ar && law.reference_en, `Bilingual references required on ${law.id}`);
    assert.match(law.effective_date, /^\d{4}-\d{2}-\d{2}$/, `ISO effective_date required on ${law.id}`);
  }
});

test('PII guard rejects 14-digit National IDs and 9-digit Tax Registration Numbers', () => {
  // National IDs (14 digits)
  assert.equal(detectSensitiveTaxOrNationalId('رقمي القومي 29901011234567').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('299-0101-1234567').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('٢٩٩٠١٠١١٢٣٤٥٦٧').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('My National ID is 30105051234567 please check').blocked, true);

  // Tax Registration Numbers (9 digits)
  assert.equal(detectSensitiveTaxOrNationalId('رقم التسجيل الضريبي 123-456-789').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('123 456 789').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('123456789').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('١٢٣-٤٥٦-٧٨٩').blocked, true);
  assert.equal(detectSensitiveTaxOrNationalId('TRN: 456789123').blocked, true);
});

test('PII guard allows legitimate tax law numbers, years, rates, and thresholds', () => {
  assert.equal(detectSensitiveTaxOrNationalId('ما هي المادة 31 من قانون 206 لسنة 2020؟').blocked, false);
  assert.equal(detectSensitiveTaxOrNationalId('هل حد التسجيل في القيمة المضافة 500000 جنيه بنسبة 14%؟').blocked, false);
  assert.equal(detectSensitiveTaxOrNationalId('What are the income tax brackets under Law 91 of 2005 and Law 7 of 2024?').blocked, false);
});

function assertMandatoryComplianceFields(result, lang) {
  assert.ok(typeof result.answer === 'string' && result.answer.length > 10, 'answer must be non-empty');
  assert.ok(typeof result.reference === 'string' && result.reference.length > 5, 'reference must be non-empty');
  assert.ok(typeof result.effectiveDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.effectiveDate), 'effectiveDate must be valid');
  assert.ok(typeof result.disclaimer === 'string' && result.disclaimer.length > 10, 'disclaimer must be non-empty');
  if (lang === 'ar') {
    assert.ok(result.disclaimer.includes('استرشادية') && result.disclaimer.includes('فتوى'), 'Arabic disclaimer must mention guidance and not a fatwa');
  } else {
    assert.ok(result.disclaimer.toLowerCase().includes('guidance') && result.disclaimer.toLowerCase().includes('binding'), 'English disclaimer must mention guidance and non-binding');
  }
  assert.ok(Array.isArray(result.suggestedQuestions) && result.suggestedQuestions.length === 3, 'Must return exactly 3 suggested questions');
}

test('Search engine returns compliant bilingual answers across both tracks and fallback/rejection', () => {
  // Arabic External match
  const resArExt = answerQuery({
    query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resArExt.rejected, false);
  assert.equal(resArExt.matched, true);
  assert.equal(resArExt.matchedLawId, 'law-vat-threshold');
  assert.equal(resArExt.internalNote, null);
  assertMandatoryComplianceFields(resArExt, 'ar');

  // English Internal match (surfaces internalNote)
  const resEnInt = answerQuery({
    query: 'What are the criteria for disregarding taxpayer books during a tax audit?',
    track: 'internal',
    lang: 'en',
    data: dataset
  });
  assert.equal(resEnInt.rejected, false);
  assert.equal(resEnInt.matched, true);
  assert.equal(resEnInt.matchedLawId, 'law-internal-disregard-books');
  assert.ok(resEnInt.internalNote && resEnInt.internalNote.length > 10);
  assertMandatoryComplianceFields(resEnInt, 'en');

  // Unmatched fallback still satisfies all 4 mandatory requirements
  const resFallback = answerQuery({
    query: 'سؤال غير موجود في قاعدة البيانات إطلاقاً xyz123',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resFallback.rejected, false);
  assert.equal(resFallback.matched, false);
  assertMandatoryComplianceFields(resFallback, 'ar');

  // PII rejection still satisfies all 4 mandatory requirements without matching
  const resRejected = answerQuery({
    query: 'استفسار برقم تسجيل ضريبي 987-654-321',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resRejected.rejected, true);
  assertMandatoryComplianceFields(resRejected, 'ar');
});

test('Adding a new law to JSON dynamically makes it searchable without code changes', () => {
  const extendedDataset = structuredClone(dataset);
  extendedDataset.laws.push({
    id: 'law-carbon-custom-test',
    track: 'external',
    category: 'procedures',
    base_frequency: 1,
    question_ar: 'ما هي ضريبة الدمغة النسبية على الإعلانات؟',
    question_en: 'What is the proportional stamp duty on advertisements?',
    keywords_ar: ['دمغة', 'إعلانات', 'نسبية'],
    keywords_en: ['stamp duty', 'advertisements'],
    answer_ar: 'تخضع الإعلانات لضريبة الدمغة النسبية وفقاً لأحكام قانون ضريبة الدمغة.',
    answer_en: 'Advertisements are subject to proportional stamp duty under the Stamp Duty Law.',
    reference_ar: 'قانون ضريبة الدمغة رقم 111 لسنة 1980',
    reference_en: 'Stamp Duty Law No. 111 of 1980',
    effective_date: '2025-01-01',
    related_questions_ar: [],
    related_questions_en: []
  });

  const res = answerQuery({
    query: 'ضريبة الدمغة على الإعلانات',
    track: 'external',
    lang: 'ar',
    data: extendedDataset
  });
  assert.equal(res.matched, true);
  assert.equal(res.matchedLawId, 'law-carbon-custom-test');
  assertMandatoryComplianceFields(res, 'ar');
});

test('Analytics tracks FAQ frequencies and blocked PII attempts accurately', () => {
  const analytics = createInitialAnalytics(dataset);
  const initialExt = analytics.trackCounts.external;

  const matchedRes = answerQuery({
    query: 'الفاتورة الإلكترونية',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  recordQueryAnalytics(analytics, { track: 'external', result: matchedRes }, null);
  assert.equal(analytics.trackCounts.external, initialExt + 1);

  const rejectedRes = answerQuery({
    query: '29901011234567',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  recordQueryAnalytics(analytics, { track: 'external', result: rejectedRes }, null);
  assert.equal(analytics.blockedPiiCount, 1);
  assert.equal(analytics.trackCounts.external, initialExt + 1);

  const top = getTopFaqs(dataset, analytics, { trackFilter: 'all' });
  assert.ok(top.length === dataset.laws.length);
  assert.ok(top[0].totalCount >= top[1].totalCount);
});

test('2025/2026 facilitation welcome cards and deadline expiry alerts work correctly', () => {
  const cardsAr = getWelcomeCards(dataset, 'external', 'ar');
  assert.equal(cardsAr.length, 4);
  assert.ok(cardsAr.every((c) => c.category === 'facilitation_2025'));

  const resLaw5 = answerQuery({
    query: 'شروط تسوية المنازعات وفق قانون 5 لسنة 2025',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resLaw5.matched, true);
  assert.equal(resLaw5.matchedLawId, 'law-2025-dispute-amnesty');
  assert.ok(resLaw5.deadlineAlert && resLaw5.deadlineAlert.includes('المهلة'));

  const resNoDeadline = answerQuery({
    query: 'الحد الأقصى لغرامات التأخير قانون 7 لسنة 2025',
    track: 'internal',
    lang: 'en',
    data: dataset
  });
  assert.equal(resNoDeadline.matched, true);
  assert.equal(resNoDeadline.deadlineAlert, null);
  assert.ok(resNoDeadline.internalNote && resNoDeadline.internalNote.length > 5);
});

test('Egyptian colloquial Arabic queries match approved rules with structured guidance', () => {
  const resColloquialSme = answerQuery({
    query: 'عندي مشروع صغير أقل من 20 مليون إزاي أدفع ضرايب؟',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resColloquialSme.matched, true);
  assert.equal(resColloquialSme.matchedLawId, 'law-2025-sme-20m');
  assert.ok(resColloquialSme.conditions.length >= 1);
  assert.ok(resColloquialSme.documents.length >= 1);
  assert.ok(resColloquialSme.steps.length >= 1);
  assert.ok(resColloquialSme.guidanceRoute && resColloquialSme.guidanceRoute.length > 10);

  const resColloquialClose = answerQuery({
    query: 'عايز أقفل الملف الضريبي بتاعي عشان وقفت شغل',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(resColloquialClose.matched, true);
  assert.equal(resColloquialClose.matchedLawId, 'law-cessation-suspension');
});

test('Uncovered query apologizes, asks clarifying questions, and prepares PII-safe staff handoff summary', () => {
  const resUncovered = answerQuery({
    query: 'ما هي ضريبة اليخوت السياحية الخاصة في الموانئ الأجنبية؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    chatHistory: [{ rejected: false, displayUserText: 'عايز استفسر عن نشاط سياحي' }]
  });
  assert.equal(resUncovered.matched, false);
  assert.equal(resUncovered.needsEscalation, true);
  assert.ok(resUncovered.answer.includes('نعتذر'));
  assert.equal(resUncovered.clarifyingQuestions.length, 3);
  assert.ok(resUncovered.handoffSummary);
  assert.equal(resUncovered.handoffSummary.piiVerifiedClean, true);
  assert.ok(resUncovered.handoffSummary.summaryText.includes('عايز استفسر عن نشاط سياحي'));
});

test('PII rejection cites Personal Data Protection Law No. 151 of 2020', () => {
  const res = answerQuery({
    query: 'رقمي القومي 29901011234567',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(res.rejected, true);
  assert.ok(res.reference.includes('151 لسنة 2020'));
  assert.ok(res.answer.includes('151 لسنة 2020'));
  assert.ok(!res.disclaimer.includes('151 لسنة 2020'));
});

test('Website & Call Center integration API endpoints work and enforce PII guard', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const server = createStaticServer(rootDir, {
    // Isolate from .env Groq key and use closed local port to test deterministic fallback in unit suite
    groqApiKey: '',
    hybridEnabled: false,
    ollamaUrl: 'http://127.0.0.1:1/api/chat',
    ollamaTimeoutMs: 500
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');

    // Verify clean backend/frontend static routing & read-only service exposure
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('./js/app.js'));

    const serviceRes = await fetch(`${baseUrl}/services/piiGuard.js`);
    assert.equal(serviceRes.status, 200);

    const blockedSecret = await fetch(`${baseUrl}/../package.json`);
    assert.ok([403, 404].includes(blockedSecret.status));

    const blockedServerFile = await fetch(`${baseUrl}/server.js`);
    assert.equal(blockedServerFile.status, 404);

    const queryRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'law 6 2025 20 million', track: 'external', lang: 'en' })
    });
    assert.equal(queryRes.status, 200);
    const queryJson = await queryRes.json();
    assert.equal(queryJson.matched, true);

    const badHandoff = await fetch(`${baseUrl}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '123-456-789', summaryText: 'TRN 123-456-789', track: 'external' })
    });
    assert.equal(badHandoff.status, 422);

    const goodHandoff = await fetch(`${baseUrl}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'Uncovered maritime yacht tax inquiry',
        summaryText: 'Track: External | Inquiry: maritime yacht tax',
        track: 'external',
        channel: 'call_center_crm'
      })
    });
    assert.equal(goodHandoff.status, 201);
    const ticket = await goodHandoff.json();
    assert.ok(ticket.ticketId.startsWith('ETA-CC-'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Law 6/2025 advisory tax estimator calculates all brackets and rejects > 20M or other regimes', () => {
  assert.equal(estimateLaw6Tax(400_000, 'ar').rateLabel, '0.4%');
  assert.equal(estimateLaw6Tax(400_000, 'ar').estimatedTax, 1_600);
  assert.equal(estimateLaw6Tax(1_500_000, 'ar').rateLabel, '0.5%');
  assert.equal(estimateLaw6Tax(2_500_000, 'ar').rateLabel, '0.75%');
  assert.equal(estimateLaw6Tax(5_000_000, 'ar').rateLabel, '1.0%');
  assert.equal(estimateLaw6Tax(15_000_000, 'ar').rateLabel, '1.5%');

  const overLimit = estimateLaw6Tax(25_000_000, 'ar');
  assert.equal(overLimit.eligible, false);
  assert.equal(overLimit.exceedsLimit, true);

  // Conversational query estimation in chat
  const chatEst = answerQuery({
    query: 'حجم أعمالي 3.5 مليون جنيه، الضريبة كام؟',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(chatEst.matched, true);
  assert.ok(chatEst.taxEstimate && chatEst.taxEstimate.estimatedTax === 35_000);
  assert.ok(chatEst.disclaimer.includes('استرشادي'));
  assert.ok(chatEst.referenceUrl && chatEst.referenceUrl.includes('eta.gov.eg'));

  // Other regime detailed calculation notice
  const vatCalc = answerQuery({
    query: 'احسب لي ضريبة القيمة المضافة على مبيعات 500000 جنيه',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(vatCalc.taxEstimate, null);
  assert.ok(vatCalc.answer.includes('القانون رقم 6 لسنة 2025'));

  // Upper-bound phrases must NOT auto-trigger calculator
  const upperBoundQueries = [
    'ما هي مميزات النظام المبسط للمشروعات التي حجم أعمالها أقل من 20 مليون جنيه؟',
    'هل تنطبق التيسيرات على من حجم أعماله تحت 20 مليون جنيه؟',
    'حجم أعمال لا يتجاوز 20 مليون جنيه وفق القانون 6',
    'حجم أعمال حتى 20 مليون جنيه، ما الضريبة؟',
    'What are SME tax benefits for turnover under 20 million EGP?',
    'Simplified regime for sales less than 20 million EGP',
    'Tax rules for annual revenue up to 20 million EGP'
  ];
  for (const q of upperBoundQueries) {
    assert.equal(extractTurnoverFromQuery(q), null, `Expected null turnover for upper-bound query: ${q}`);
    const qRes = answerQuery({ query: q, track: 'external', lang: /[A-Za-z]/.test(q) ? 'en' : 'ar', data: dataset });
    assert.equal(qRes.taxEstimate, null, `Calculator must not auto-trigger for upper-bound query: ${q}`);
  }

  // Actual business turnover phrases DO trigger calculator
  assert.equal(extractTurnoverFromQuery('مبيعاتي 3 مليون'), 3_000_000);
  assert.equal(extractTurnoverFromQuery('حجم أعمالي 500 ألف'), 500_000);
  const actualSalesEst = answerQuery({ query: 'مبيعاتي 3 مليون', track: 'external', lang: 'ar', data: dataset });
  assert.ok(actualSalesEst.taxEstimate && actualSalesEst.taxEstimate.estimatedTax === 30_000);
});

test('Expired facilitation deadline includes available alternative and 2026 official URLs', () => {
  const law5 = answerQuery({
    query: 'شروط تسوية المنازعات وفق قانون 5 لسنة 2025',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law5.isDeadlineExpired, true);
  assert.ok(law5.alternative && law5.alternative.includes('152 لسنة 2026'));
  assert.ok(law5.referenceUrl && law5.referenceUrl.includes('eta.gov.eg'));

  const law152 = answerQuery({
    query: 'ما هو قانون 152 لسنة 2026 لإنهاء المنازعات الضريبية؟',
    track: 'internal',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law152.matched, true);
  assert.equal(law152.matchedLawId, 'law-152-2026-disputes');
  assert.ok(law152.referenceUrl.includes('law.no_.152.of_.2026.pdf'));

  const tempCard = answerQuery({
    query: 'البطاقة الضريبية المؤقتة 8 أشهر للمستثمرين',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(tempCard.matched, true);
  assert.equal(tempCard.matchedLawId, 'ann-temp-tax-card-8m');
  assert.ok(tempCard.referenceUrl.includes('portal.eta.gov.eg'));
});

test('Individual 2026 laws (148-153), Executive Instructions 17/25, and Portal Units/Videos match accurately', () => {
  const law148 = answerQuery({
    query: 'رسم تنمية الموارد القانون رقم 148 لسنة 2026 طن الأسمنت ومغادرة البلاد',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law148.matched, true);
  assert.equal(law148.matchedLawId, 'law-148-2026');
  assert.equal(law148.effectiveDate, '2026-07-29');
  assert.ok(law148.referenceUrl.includes('law.no_.148.of_.2026.pdf'));

  const law149 = answerQuery({
    query: 'تعليق ضريبة القيمة المضافة على الآلات والمعدات قانون 149 لسنة 2026',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law149.matched, true);
  assert.equal(law149.matchedLawId, 'law-149-2026');
  assert.ok(law149.referenceUrl.includes('law.no_.149.of_.2026.pdf'));

  const law150 = answerQuery({
    query: 'قانون 150 لسنة 2026 تعديل قانون الإجراءات الضريبية الموحد والدفاتر 27 مكرر',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law150.matched, true);
  assert.equal(law150.matchedLawId, 'law-150-2026');
  assert.ok(law150.referenceUrl.includes('law.no_.150.of_.2026.pdf'));

  const law151 = answerQuery({
    query: 'حافز الطرح بالبورصة 15% وتعديلات قانون الضريبة على الدخل 151 لسنة 2026',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law151.matched, true);
  assert.equal(law151.matchedLawId, 'law-151-2026');
  assert.ok(law151.referenceUrl.includes('law.no_.151.of_.2026.pdf'));

  const law153 = answerQuery({
    query: 'ضريبة الدمغة على تداول الأوراق المالية بالبورصة قانون 153 لسنة 2026',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(law153.matched, true);
  assert.equal(law153.matchedLawId, 'law-153-2026');
  assert.ok(law153.referenceUrl.includes('law.no_.153.of_.2026.pdf'));

  const inst = answerQuery({
    query: 'التعليمات التنفيذية 17 و25 لسنة 2025 ونموذج 1 ونموذج 2',
    track: 'internal',
    lang: 'ar',
    data: dataset
  });
  assert.equal(inst.matched, true);
  assert.equal(inst.matchedLawId, 'eta-instructions-forms-2025');
  assert.ok(inst.referenceUrl.includes('instructions.no_.25.of_.2025.pdf'));

  const units = answerQuery({
    query: 'كيف أقدم طلباً لوحدة دعم المستثمرين أو وحدة الرأي المسبق أو وحدة الشكاوى؟',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(units.matched, true);
  assert.equal(units.matchedLawId, 'eta-units-portal-videos-2025');
  assert.ok(units.answer.includes('16395'));

  const tp = answerQuery({
    query: 'حد دراسة التسعير التحويلي 30 مليون للأطراف المرتبطة',
    track: 'internal',
    lang: 'ar',
    data: dataset
  });
  assert.equal(tp.matched, true);
  assert.equal(tp.matchedLawId, 'law-internal-transfer-pricing');
  assert.ok(tp.answer.includes('30 مليون'));
});

test('Official ETA news pages rules (Decree 420 forms, Platinum White List, Real Estate 2.5%, Distinguished Centers) match accurately', () => {
  const d420 = answerQuery({
    query: 'قرار وزير المالية رقم 420 لسنة 2025 نموذج 1/10 ونموذج 20 إقرارات',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(d420.matched, true);
  assert.equal(d420.matchedLawId, 'decree-420-2025');
  assert.ok(d420.answer.includes('1/10') && d420.answer.includes('1/11'));

  const wl = answerQuery({
    query: 'كارت التميز الضريبي البلاتينيوم والقائمة البيضاء',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(wl.matched, true);
  assert.equal(wl.matchedLawId, 'ann-white-list-excellence');
  assert.ok(wl.answer.includes('البلاتينيوم'));

  const re = answerQuery({
    query: 'ضريبة التصرفات العقارية 2.5% إعفاء أقارب الدرجة الأولى تطبيق موبايل',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(re.matched, true);
  assert.equal(re.matchedLawId, 'eta-real-estate-disposal-mobile-2026');
  assert.ok(re.answer.includes('60 يوماً'));

  const fin = answerQuery({
    query: 'تمويل جهاز تنمية المشروعات والمراكز الضريبية المتميزة القاهرة الجديدة والعلمين',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(fin.matched, true);
  assert.equal(fin.matchedLawId, 'ann-sme-financing');
  assert.ok(fin.answer.includes('القاهرة الجديدة'));
});

test('RAG pipeline retrieves laws, blocks PII before Ollama, passes think:false & temperature:0.1, and falls back when Ollama is offline', async () => {
  const rootDir = path.resolve(__dirname, '..');

  // 1. Retriever check (surfaces law metadata, conditions, documents, steps, and respects track)
  const retrieved = retrieveRelevantLaws({
    query: 'عندي مشروع صغير أقل من 20 مليون إزاي أدفع ضرايب؟',
    track: 'external',
    lang: 'ar',
    data: dataset
  });
  assert.equal(retrieved.blocked, false);
  assert.ok(retrieved.laws.length >= 1);
  assert.equal(retrieved.laws[0].id, 'law-2025-sme-20m');
  assert.ok(retrieved.laws[0].effectiveDate);
  assert.ok(retrieved.laws[0].conditions.length >= 1);
  assert.ok(retrieved.laws[0].documents.length >= 1);
  assert.ok(retrieved.laws[0].steps.length >= 1);
  assert.equal(retrieved.laws[0].internalNote, null);

  // 2. Mocked Ollama HTTP server verifying exact payload (model, think:false, options.temperature:0.1, strict system prompt)
  let ollamaCalls = 0;
  let lastOllamaPayload = null;
  const mockOllama = (await import('node:http')).default.createServer(async (req, res) => {
    ollamaCalls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    lastOllamaPayload = JSON.parse(raw);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      model: lastOllamaPayload.model,
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answer: 'وفقاً للقانون رقم 6 لسنة 2025، تخضع المشروعات حتى 20 مليون جنيه لضريبة نسبية مبسطة من رقم الأعمال تبدأ من 0.4% وحتى 1.5%.',
          reference: 'القانون رقم 6 لسنة 2025',
          effectiveDate: '2025-02-13',
          deadlineAlert: null,
          disclaimer: 'هذه الإجابة استرشادية فقط ولا تُعد فتوى ضريبية ملزمة.',
          suggestedQuestions: [
            'ما هي نسب الضريبة المبسطة حسب شرائح حجم الأعمال في القانون 6 لسنة 2025؟',
            'ما هي السجلات المطلوبة للانضمام إلى النظام الضريبي المبسط؟',
            'كيف أقدم طلب الانضمام إلكترونياً عبر بوابة المصلحة؟'
          ]
        })
      }
    }));
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockOllamaPort = mockOllama.address().port;

  const ragServer = createStaticServer(rootDir, {
    colabUrl: '',
    groqApiKey: '',
    hybridEnabled: false,
    ollamaUrl: `http://127.0.0.1:${mockOllamaPort}/api/chat`,
    ollamaModel: 'qwen3:4b',
    ollamaTimeoutMs: 5000
  });
  await new Promise((resolve) => ragServer.listen(0, '127.0.0.1', resolve));
  const ragBaseUrl = `http://127.0.0.1:${ragServer.address().port}`;

  try {
    // 2A. PII must be blocked BEFORE calling Ollama
    const piiRes = await fetch(`${ragBaseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'رقمي القومي 29901011234567 عايز اعرف الضريبة', track: 'external', lang: 'ar' })
    });
    assert.equal(piiRes.status, 200);
    const piiJson = await piiRes.json();
    assert.equal(piiJson.rejected, true);
    assert.equal(piiJson.llm.status, 'blocked_pii');
    assert.equal(ollamaCalls, 0, 'Ollama must NOT be called when PII is detected');

    // 2B. Uncovered query skips Ollama & prepares clarifying questions + /api/handoff summary
    const unmatchedRes = await fetch(`${ragBaseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'ما هي ضريبة اليخوت السياحية في الموانئ الأجنبية؟', track: 'external', lang: 'ar' })
    });
    const unmatchedJson = await unmatchedRes.json();
    assert.equal(unmatchedJson.matched, false);
    assert.equal(unmatchedJson.needsEscalation, true);
    assert.equal(unmatchedJson.clarifyingQuestions.length, 3);
    assert.ok(unmatchedJson.handoffSummary?.summaryText);
    assert.equal(ollamaCalls, 0, 'Ollama must NOT be called when no sufficiently matching laws are retrieved');

    // 2C. Matched colloquial query calls Ollama with think:false, temperature:0.1, qwen3:4b & strict prompt
    const ragRes = await fetch(`${ragBaseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'عندي مشروع صغير أقل من 20 مليون إزاي أدفع ضرايب؟', track: 'external', lang: 'ar' })
    });
    assert.equal(ragRes.status, 200);
    const ragJson = await ragRes.json();
    assert.equal(ollamaCalls, 1);
    assert.equal(lastOllamaPayload.model, 'qwen3:4b');
    assert.equal(lastOllamaPayload.think, false);
    assert.equal(lastOllamaPayload.options.temperature, 0.1);
    assert.ok(lastOllamaPayload.messages[0].content.includes('العربية الفصحى المبسطة'));
    assert.ok(lastOllamaPayload.messages[1].content.includes('law-2025-sme-20m'));
    assert.ok(lastOllamaPayload.messages[0].content.includes('للاستفادة من التيسيرات'));
    assert.ok(lastOllamaPayload.messages[0].content.includes('نقاط مرقّمة كل نقطة في سطر مستقل'));
    assert.equal(ragJson.llm.used, true);
    assert.equal(ragJson.llm.fallback, false);
    assert.equal(ragJson.llm.model, 'qwen3:4b');
    assertMandatoryComplianceFields(ragJson, 'ar');

    // 2D. English question triggers English system prompt even if UI lang was 'ar'
    const enRes = await fetch(`${ragBaseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'What are the benefits under Law 6 of 2025?', track: 'internal', lang: 'ar' })
    });
    assert.equal(enRes.status, 200);
    assert.equal(ollamaCalls, 2);
    assert.ok(lastOllamaPayload.messages[0].content.includes('accurate tax-domain English'));
    assert.ok(lastOllamaPayload.messages[0].content.includes('numbered items each on its own separate line'));
    assert.ok(lastOllamaPayload.messages[0].content.includes('Internal Staff Track'));
  } finally {
    await new Promise((resolve) => ragServer.close(resolve));
    await new Promise((resolve) => mockOllama.close(resolve));
  }

  // 3. Offline Ollama Fallback returns searchEngine answer automatically with connection status
  const fallbackRes = await runRagQuery({
    query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: { url: '' },
    groqConfig: { apiKey: '' },
    ollamaConfig: {
      url: 'http://127.0.0.1:1/api/chat',
      model: 'qwen3:4b',
      timeoutMs: 500
    }
  });
  assert.equal(fallbackRes.matched, true);
  assert.equal(fallbackRes.matchedLawId, 'law-vat-threshold');
  assert.equal(fallbackRes.llm.used, false);
  assert.equal(fallbackRes.llm.fallback, true);
  assert.equal(fallbackRes.llm.status, 'fallback_offline');
  assertMandatoryComplianceFields(fallbackRes, 'ar');

  // 4. Truncated JSON from Ollama still extracts clean answer prose & available suggestions without raw JSON leaking
  const truncatedRes = await runRagQuery({
    query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: { url: '' },
    groqConfig: { apiKey: '' },
    ollamaConfig: {
      model: 'qwen3:4b',
      chatFn: async () => ({
        model: 'qwen3:4b',
        content: '{"answer": "حد التسجيل 500 ألف جنيه سنوياً وفق قانون 67 لسنة 2016.", "suggestedQuestions": ["ما السعر العام؟", "متى يقدم الإقرار'
      })
    }
  });
  assert.equal(truncatedRes.llm.used, true);
  assert.equal(truncatedRes.answer, 'حد التسجيل 500 ألف جنيه سنوياً وفق قانون 67 لسنة 2016.');
  assert.equal(truncatedRes.suggestedQuestions.length, 3);
});

test('Groq API acts as primary fast provider with PII guard first, and cascades to Ollama then searchEngine on failure', async () => {
  const rootDir = path.resolve(__dirname, '..');
  let groqCalls = 0;
  let lastGroqPayload = null;
  let lastGroqAuth = null;

  const mockGroq = (await import('node:http')).default.createServer(async (req, res) => {
    groqCalls += 1;
    lastGroqAuth = req.headers.authorization;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    lastGroqPayload = JSON.parse(raw);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      model: lastGroqPayload.model,
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            answer: 'للاستفادة من التيسيرات الضريبية، اتبع الخطوات التالية:\n1. تحقق من رقم الأعمال.\n2. قدم الطلب إلكترونياً.',
            deadlineAlert: null,
            suggestedQuestions: ['سؤال 1؟', 'سؤال 2؟', 'سؤال 3؟']
          })
        }
      }]
    }));
  });
  await new Promise((resolve) => mockGroq.listen(0, '127.0.0.1', resolve));

  let ollamaFallbackCalls = 0;
  const mockOllama = (await import('node:http')).default.createServer(async (req, res) => {
    ollamaFallbackCalls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      model: payload.model,
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answer: 'إجابة احتياطية من Ollama المحلي.',
          suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
        })
      }
    }));
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));

  const groqUrl = `http://127.0.0.1:${mockGroq.address().port}/openai/v1/chat/completions`;
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;
  const server = createStaticServer(rootDir, {
    colabUrl: '',
    groqApiKey: 'gsk_test_dummy_key',
    groqModel: 'openai/gpt-oss-20b',
    groqUrl,
    hybridEnabled: false,
    ollamaUrl,
    ollamaModel: 'qwen3:4b'
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. PII blocked locally BEFORE Groq or Ollama
    const piiRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'رقمي الضريبي 123-456-789', track: 'external', lang: 'ar' })
    });
    const piiJson = await piiRes.json();
    assert.equal(piiJson.rejected, true);
    assert.equal(groqCalls, 0);
    assert.equal(ollamaFallbackCalls, 0);

    // 2. Normal matched query goes to Groq with temperature:0.1, max_tokens:350
    const groqRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟', track: 'external', lang: 'ar' })
    });
    const groqJson = await groqRes.json();
    assert.equal(groqCalls, 1);
    assert.equal(ollamaFallbackCalls, 0);
    assert.equal(lastGroqAuth, 'Bearer gsk_test_dummy_key');
    assert.equal(lastGroqPayload.model, 'openai/gpt-oss-20b');
    assert.equal(lastGroqPayload.temperature, 0.1);
    assert.equal(lastGroqPayload.max_tokens, 350);
    assert.equal(lastGroqPayload.reasoning_effort, 'low');
    assert.equal(groqJson.llm.provider, 'groq');
    assert.equal(groqJson.llm.model, 'openai/gpt-oss-20b');
    assert.equal(groqJson.llm.used, true);
    assert.equal(groqJson.llm.fallback, false);

    // 2B. Qwen3 on Groq passes reasoning_effort: "none" to disable thinking mode
    const qwenGroqRes = await runRagQuery({
      query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
      track: 'external',
      lang: 'ar',
      data: dataset,
      colabConfig: { url: '' },
      groqConfig: { apiKey: 'gsk_test_dummy_key', model: 'qwen/qwen3.8-27b', url: groqUrl },
      ollamaConfig: { url: ollamaUrl, model: 'qwen3:4b' }
    });
    assert.equal(lastGroqPayload.model, 'qwen/qwen3.8-27b');
    assert.equal(lastGroqPayload.reasoning_effort, 'none');
    assert.equal(qwenGroqRes.llm.provider, 'groq');

    // 3. Groq failure cascades automatically to local Ollama
    const cascadeToOllama = await runRagQuery({
      query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
      track: 'external',
      lang: 'ar',
      data: dataset,
      colabConfig: { url: '' },
      groqConfig: { apiKey: 'gsk_test_dummy_key', url: 'http://127.0.0.1:1/fail', timeoutMs: 300 },
      ollamaConfig: { url: ollamaUrl, model: 'qwen3:4b', timeoutMs: 2000 }
    });
    assert.equal(ollamaFallbackCalls, 1);
    assert.equal(cascadeToOllama.llm.provider, 'ollama');
    assert.equal(cascadeToOllama.llm.model, 'qwen3:4b');
    assert.equal(cascadeToOllama.llm.used, true);
    assert.equal(cascadeToOllama.llm.fallback, true);
    assert.equal(cascadeToOllama.llm.fallbackFrom, 'groq');
    assert.equal(cascadeToOllama.llm.status, 'fallback_ollama');

    // 4. Both Groq and Ollama failing cascades cleanly to searchEngine.js
    const cascadeToEngine = await runRagQuery({
      query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
      track: 'external',
      lang: 'ar',
      data: dataset,
      colabConfig: { url: '' },
      groqConfig: { apiKey: 'gsk_test_dummy_key', url: 'http://127.0.0.1:1/fail', timeoutMs: 300 },
      ollamaConfig: { url: 'http://127.0.0.1:1/fail', model: 'qwen3:4b', timeoutMs: 300 }
    });
    assert.equal(cascadeToEngine.matched, true);
    assert.equal(cascadeToEngine.llm.provider, 'searchEngine');
    assert.equal(cascadeToEngine.llm.used, false);
    assert.equal(cascadeToEngine.llm.fallback, true);
    assert.equal(cascadeToEngine.llm.status, 'fallback_offline');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockGroq.close(resolve));
    await new Promise((resolve) => mockOllama.close(resolve));
  }
});

test('Small-talk greetings, identity, and thanks work without logging analytics; mixed greeting+question routes to RAG', async () => {
  const rootDir = path.resolve(__dirname, '..');
  let llmCalls = 0;
  let lastPayload = null;

  const mockGroq = (await import('node:http')).default.createServer(async (req, res) => {
    llmCalls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    lastPayload = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      model: lastPayload.model,
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            answer: 'للاستفادة من القانون 6 لسنة 2025...',
            suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
          })
        }
      }]
    }));
  });
  await new Promise((resolve) => mockGroq.listen(0, '127.0.0.1', resolve));

  const server = createStaticServer(rootDir, {
    colabUrl: '',
    groqApiKey: 'gsk_test_dummy',
    groqModel: 'qwen/qwen3.8-27b',
    groqUrl: `http://127.0.0.1:${mockGroq.address().port}/openai/v1/chat/completions`,
    hybridEnabled: false,
    ollamaUrl: 'http://127.0.0.1:1/fail'
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const analytics = createInitialAnalytics(dataset);
    const initialExt = analytics.trackCounts.external;

    // 1. Pure Arabic & Egyptian greetings + identity + English greeting route to CONVERSATIONAL bank (instant, no analytics, no disclaimer/refs)
    for (const q of ['السلام عليكم', 'إزيك', 'أنت مين؟', 'Hello']) {
      const r = await (await fetch(`${baseUrl}/api/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, track: 'external', lang: 'ar' })
      })).json();
      assert.equal(r.intent, 'CONVERSATIONAL');
      assert.equal(r.isSmallTalk, true, `Expected small talk for: ${q}`);
      assert.equal(r.showDisclaimer, false);
      assert.equal(r.showReferences, false);
      assert.equal(r.skipAnalytics, true);
      assert.equal(r.needsEscalation, false);
      assert.equal(r.handoffSummary, null);
      assert.equal(r.suggestedQuestions.length, 3);
      assert.equal(r.llm.provider, 'conversational_bank');
      recordQueryAnalytics(analytics, { track: 'external', result: r }, null);
    }
    assert.equal(analytics.trackCounts.external, initialExt, 'Greetings must NOT be logged to dashboard analytics');
    assert.equal(analytics.liveQueriesCount, 0);
    assert.equal(llmCalls, 0);

    // 2. Thanks / Farewell
    const thx = await (await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'شكراً جزيلاً', track: 'external', lang: 'ar' })
    })).json();
    assert.equal(thx.intent, 'CONVERSATIONAL');
    assert.equal(thx.isSmallTalk, true);
    assert.equal(thx.smallTalkType, 'thanks');
    assert.equal(thx.showDisclaimer, false);
    assert.equal(thx.showReferences, false);
    assert.equal(llmCalls, 0);

    // 3. Greeting + Tax question in same message MUST bypass CONVERSATIONAL and reach TAX_QUERY RAG (temp 0.1)
    const mixed = await (await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'مرحباً، عايز أعرف شروط القانون 6', track: 'external', lang: 'ar' })
    })).json();
    assert.equal(mixed.intent, 'TAX_QUERY');
    assert.equal(mixed.showDisclaimer, true);
    assert.equal(mixed.showReferences, true);
    assert.ok(!mixed.isSmallTalk);
    assert.equal(mixed.matched, true);
    assert.equal(mixed.matchedLawId, 'law-2025-sme-20m');
    assert.equal(lastPayload.temperature, 0.1);
    assert.equal(llmCalls, 1);

    // 4. Conversation history (last 6 messages) & follow-up cue inherits active law context without PII leak
    const followUp = await (await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'والورق؟',
        track: 'external',
        lang: 'ar',
        history: [
          { role: 'user', content: 'عايز اعرف شروط القانون 6' },
          { role: 'assistant', content: 'يمكنك الانضمام...', matchedLawId: 'law-2025-sme-20m' },
          { role: 'user', content: 'رقمي القومي 29901011234567' }
        ]
      })
    })).json();
    assert.equal(followUp.matched, true);
    assert.equal(followUp.matchedLawId, 'law-2025-sme-20m');
    assert.equal(followUp.inheritedFromHistory, true);
    assert.equal(llmCalls, 2);
    // Ensure history messages were passed and PII inside history was stripped
    const sentRoles = lastPayload.messages.map((m) => m.role);
    assert.deepEqual(sentRoles, ['system', 'user', 'assistant', 'user']);
    assert.ok(!JSON.stringify(lastPayload.messages).includes('29901011234567'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockGroq.close(resolve));
  }
});

test('Hybrid Search (bge-m3 60% semantic + 40% keyword), hash caching, fallback, and qwen2.5:1.5b 1-law settings work', async () => {
  const os = await import('node:os');
  const tmpCache = path.join(os.tmpdir(), `tax_embed_cache_test_${Date.now()}.json`);

  // 1. Cosine similarity sanity check
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [0, 1, 0])) < 1e-6);

  // 2. Embeddings cache hashes dataset, generates via /api/embed, and skips recomputation when unchanged
  let embedCalls = 0;
  const mockEmbedServer = (await import('node:http')).default.createServer(async (req, res) => {
    embedCalls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    assert.equal(payload.model, 'bge-m3');
    const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
    const vectors = inputs.map((txt) => {
      // Encode deterministic semantic signature uniquely for Law 6 vs VAT vs others
      if (/المواد 1 إلى 16|0\.4% أقل من 500 ألف/i.test(txt)) return [0.95, 0.1, 0.0];
      if (/حد التسجيل الإلزامي في ضريبة القيمة المضافة|500,000/i.test(txt)) return [0.1, 0.95, 0.0];
      return [0.0, 0.0, 0.5];
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'bge-m3', embeddings: vectors }));
  });
  await new Promise((resolve) => mockEmbedServer.listen(0, '127.0.0.1', resolve));
  const embedUrl = `http://127.0.0.1:${mockEmbedServer.address().port}/api/embed`;

  try {
    const cache1 = await ensureEmbeddingsCache({
      data: dataset,
      cacheFilePath: tmpCache,
      embedUrl,
      embedModel: 'bge-m3'
    });
    assert.ok(cache1 && cache1.hash && cache1.embeddings['law-2025-sme-20m']);
    const firstBatchCalls = embedCalls;
    assert.ok(firstBatchCalls >= 1);

    // Second call with unchanged dataset MUST hit cache with 0 embed calls
    const cache2 = await ensureEmbeddingsCache({
      data: dataset,
      cacheFilePath: tmpCache,
      embedUrl,
      embedModel: 'bge-m3'
    });
    assert.equal(cache2.hash, cache1.hash);
    assert.equal(embedCalls, firstBatchCalls, 'Unchanged tax_laws.json must reuse embeddings_cache.json');

    // 3. Hybrid Search fuses 60% semantic + 40% keyword to match paraphrased queries
    const paraphraseRes = retrieveRelevantLawsHybrid({
      query: 'لو أنا منشأة صغيرة حجم مبيعاتها لا يتخطى سقف التيسيرات كيف أُحاسب ضريبياً؟',
      track: 'external',
      lang: 'ar',
      data: dataset,
      queryEmbedding: [0.95, 0.1, 0.0],
      lawEmbeddings: cache1.embeddings
    });
    assert.equal(paraphraseRes.hybridActive, true);
    assert.ok(paraphraseRes.laws.length >= 1);
    assert.equal(paraphraseRes.laws[0].id, 'law-2025-sme-20m');

    // 4. Safe fallback to keyword-only when embeddings are missing (Ollama offline or bge-m3 absent)
    const offlineHybrid = hybridRankLaws({
      query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
      track: 'external',
      data: dataset,
      queryEmbedding: null,
      lawEmbeddings: null
    });
    assert.equal(offlineHybrid.hybridActive, false);
    assert.equal(offlineHybrid.ranked[0].law.id, 'law-vat-threshold');

    // 5. Default Ollama fallback model qwen2.5:1.5b uses 1 closest law, keep_alive:'30m', num_predict:180
    let capturedOllamaBody = null;
    const mockOllama15b = (await import('node:http')).default.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      capturedOllamaBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: capturedOllamaBody.model,
        message: { role: 'assistant', content: JSON.stringify({ answer: 'إجابة مختصرة من qwen2.5:1.5b', suggestedQuestions: ['س1؟', 'س2؟', 'س3؟'] }) }
      }));
    });
    await new Promise((resolve) => mockOllama15b.listen(0, '127.0.0.1', resolve));

    try {
      assert.equal(DEFAULT_OLLAMA_MODEL, 'qwen2.5:1.5b');
      const ollamaFallback = await runRagQuery({
        query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
        track: 'external',
        lang: 'ar',
        data: dataset,
        colabConfig: { url: '' },
        groqConfig: { apiKey: '' },
        ollamaConfig: {
          url: `http://127.0.0.1:${mockOllama15b.address().port}/api/chat`,
          model: 'qwen2.5:1.5b'
        },
        hybridConfig: {
          cacheFilePath: tmpCache,
          embedUrl,
          embedModel: 'bge-m3'
        }
      });
      assert.equal(ollamaFallback.llm.provider, 'ollama');
      assert.equal(ollamaFallback.llm.model, 'qwen2.5:1.5b');
      assert.equal(ollamaFallback.searchMeta.mode, 'hybrid');
      assert.equal(ollamaFallback.searchMeta.embedModel, 'bge-m3');
      assert.equal(capturedOllamaBody.keep_alive, '30m');
      assert.equal(capturedOllamaBody.options.num_predict, 180);
      assert.equal(capturedOllamaBody.options.temperature, 0.1);
      assert.equal(capturedOllamaBody.think, undefined);
      // Verify ONLY 1 closest law was sent in the Ollama user message
      const userMsg = capturedOllamaBody.messages[capturedOllamaBody.messages.length - 1].content;
      assert.ok(userMsg.includes('--- Law 1 ---') && !userMsg.includes('--- Law 2 ---'));
    } finally {
      await new Promise((resolve) => mockOllama15b.close(resolve));
    }
  } finally {
    await new Promise((resolve) => mockEmbedServer.close(resolve));
    fs.rmSync(tmpCache, { force: true });
  }
});

test('Phase 2: searchEngine scores faqs & examples, tracks deadline_date isExpired, and attaches 2 FAQs + 1 example to RAG prompt', () => {
  // 1. Expired deadline check (Law 5/2025 -> deadline_date 2025-08-12)
  const expiredRes = answerQuery({
    query: 'تسوية نزاع تقديري وفق قانون 5 لسنة 2025',
    track: 'external',
    lang: 'ar',
    data: dataset,
    referenceDate: '2026-12-06'
  });
  assert.equal(expiredRes.matched, true);
  assert.equal(expiredRes.isExpired, true);
  assert.equal(expiredRes.deadlineDate, '2025-08-12');

  // 2. Active deadline check (Law 152/2026 -> deadline_date 2026-12-31)
  const activeRes = answerQuery({
    query: 'قانون 152 لسنة 2026 انهاء المنازعات الضريبية',
    track: 'external',
    lang: 'ar',
    data: dataset,
    referenceDate: '2026-12-06'
  });
  assert.equal(activeRes.matched, true);
  assert.equal(activeRes.isExpired, false);
  assert.equal(activeRes.deadlineDate, '2026-12-31');

  // 3. Retrieved law includes faqs & examples, and buildRagUserMessage attaches up to 2 FAQs + 1 example
  const ret = retrieveRelevantLaws({
    query: 'اديني مثال لحساب ضريبة قانون 6 لسنة 2025 على 6000000',
    track: 'external',
    lang: 'ar',
    data: dataset,
    topK: 1,
    referenceDate: '2026-12-06'
  });
  assert.ok(ret.laws.length === 1);
  assert.ok((ret.laws[0].faqs || []).length >= 2);
  assert.ok((ret.laws[0].examples || []).length >= 1);

  const userPrompt = buildRagUserMessage({
    query: 'اديني مثال لحساب ضريبة قانون 6 لسنة 2025',
    track: 'external',
    lang: 'ar',
    retrievedLaws: ret.laws
  });
  assert.ok(userPrompt.includes('أقرب الأسئلة الشائعة من المصدر:'));
  assert.ok(userPrompt.includes('س1:') && userPrompt.includes('س2:'));
  assert.ok(userPrompt.includes('مثال عملي معتمد:'));
});

test('Colab Ollama acts as primary provider over Groq and falls back to local Ollama when Colab is down', async () => {
  const http = await import('node:http');
  let capturedColabReq = null;
  const mockColab = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    capturedColabReq = { url: req.url, headers: req.headers, body: JSON.parse(raw) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'qwen3:8b',
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answer: 'إجابة سريعة من نموذج qwen3:8b على Colab.',
          deadlineAlert: null,
          suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
        })
      }
    }));
  });
  await new Promise((resolve) => mockColab.listen(0, '127.0.0.1', resolve));

  try {
    const colabSuccess = await runRagQuery({
      query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
      track: 'external',
      lang: 'ar',
      data: dataset,
      colabConfig: {
        url: `http://127.0.0.1:${mockColab.address().port}`,
        model: 'qwen3:8b'
      },
      groqConfig: {
        apiKey: 'gsk_should_not_be_called',
        chatFn: async () => { throw new Error('Groq must be skipped when Colab is configured'); }
      },
      hybridConfig: { enabled: false }
    });
    assert.equal(colabSuccess.llm.provider, 'colab');
    assert.equal(colabSuccess.llm.model, 'qwen3:8b');
    assert.equal(colabSuccess.llm.fallback, false);
    assert.equal(capturedColabReq.url, '/api/chat');
    assert.equal(capturedColabReq.body.think, false);
    assert.equal(capturedColabReq.body.options.temperature, 0.1);
  } finally {
    await new Promise((resolve) => mockColab.close(resolve));
  }

  // Fallback from unreachable Colab -> local Ollama
  const colabDownFallback = await runRagQuery({
    query: 'ما هو حد التسجيل في ضريبة القيمة المضافة؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: {
      url: 'http://127.0.0.1:1',
      model: 'qwen3:8b',
      timeoutMs: 250
    },
    ollamaConfig: {
      chatFn: async () => ({
        model: 'qwen2.5:1.5b',
        content: JSON.stringify({ answer: 'رد احتياطي من Ollama المحلي', suggestedQuestions: ['س1؟', 'س2؟', 'س3؟'] })
      })
    },
    hybridConfig: { enabled: false }
  });
  assert.equal(colabDownFallback.llm.provider, 'ollama');
  assert.equal(colabDownFallback.llm.fallback, true);
  assert.equal(colabDownFallback.llm.fallbackFrom, 'colab');
  assert.ok(colabDownFallback.llm.statusLabelAr.includes('Colab'));
});

test('3-Way Intent Router (CONVERSATIONAL, TAX_QUERY, TAX_UNCOVERED, NON_TAX) routes accurately', async () => {
  // 1. Unit checks for classifyIntent()
  assert.equal(classifyIntent('عايز أبدأ منين؟', [], { matched: false }), 'CONVERSATIONAL');
  assert.equal(classifyIntent('شروط القانون 6', [], { matched: true }), 'TAX_QUERY');
  assert.equal(
    classifyIntent('والورق؟', [{ role: 'assistant', content: '...', intent: 'TAX_QUERY', matchedLawId: 'law-2025-sme-20m' }], { matched: false }),
    'TAX_QUERY'
  );
  assert.equal(classifyIntent('ما هي ضريبة الجمارك على استيراد السيارات الكهربائية؟', [], { matched: false }), 'TAX_UNCOVERED');
  assert.equal(classifyIntent('ما هي حالة الطقس اليوم في القاهرة؟', [], { matched: false }), 'NON_TAX');

  // 2. End-to-end NON_TAX & TAX_UNCOVERED behavior in runRagQuery
  const nonTaxRes = await runRagQuery({
    query: 'مين فاز في ماتش الكورة النهارده؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: {
      url: 'http://mock-colab',
      chatFn: async ({ temperature }) => {
        assert.equal(temperature, 0.4);
        return {
          model: 'qwen3:8b',
          content: JSON.stringify({
            answer: 'أهلاً بك! أنا متخصص فقط في القوانين والتيسيرات الضريبية المصرية ولا أتابع أخبار الكرة.',
            suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
          })
        };
      }
    },
    hybridConfig: { enabled: false }
  });
  assert.equal(nonTaxRes.intent, 'NON_TAX');
  assert.equal(nonTaxRes.showDisclaimer, false);
  assert.equal(nonTaxRes.showReferences, false);
  assert.equal(nonTaxRes.skipAnalytics, true);
  assert.equal(nonTaxRes.needsEscalation, false);
  assert.equal(nonTaxRes.handoffSummary, null);
  assert.equal(nonTaxRes.suggestedQuestions.length, 3);

  const uncoveredTaxRes = await runRagQuery({
    query: 'ما هي ضريبة الملاهي على دور السينما والمسارح في المحافظات؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: { url: '' },
    groqConfig: { apiKey: '' },
    ollamaConfig: { url: 'http://127.0.0.1:1/fail' },
    hybridConfig: { enabled: false }
  });
  assert.equal(uncoveredTaxRes.intent, 'TAX_UNCOVERED');
  assert.equal(uncoveredTaxRes.needsEscalation, true);
  assert.ok(uncoveredTaxRes.handoffSummary?.summaryText);
});

test('Conversational Bank (10 categories), non-repeating replies, Dynamic LLM Chitchat (temp 0.6), and mixed greeting+tax routing', async () => {
  const bankPath = path.resolve(__dirname, '../backend/data/conversational_replies.json');
  const bank = JSON.parse(fs.readFileSync(bankPath, 'utf8'));
  assert.equal(bank.categories.length, 10);
  for (const cat of bank.categories) {
    assert.ok(cat.triggers.length >= 4, `Category ${cat.id} needs triggers`);
    assert.ok(cat.replies_ar.length >= 3, `Category ${cat.id} needs 3+ replies_ar`);
    assert.ok(cat.replies_en.length >= 3, `Category ${cat.id} needs 3+ replies_en`);
    assert.equal(cat.quick_suggestions_ar.length, 3);
    assert.equal(cat.quick_suggestions_en.length, 3);
  }

  // 1. Non-repeating instant reply from bank
  const morningCat = bank.categories.find((c) => c.id === 'greeting_morning');
  const firstReply = morningCat.replies_ar[0];
  const r2 = await runRagQuery({
    query: 'صباح الخير',
    track: 'external',
    lang: 'ar',
    data: dataset,
    history: [{ role: 'assistant', content: firstReply }],
    colabConfig: { url: '' },
    groqConfig: { apiKey: '' },
    hybridConfig: { enabled: false }
  });
  assert.equal(r2.intent, 'CONVERSATIONAL');
  assert.equal(r2.llm.provider, 'conversational_bank');
  assert.notEqual(r2.answer, firstReply);
  assert.equal(r2.showDisclaimer, false);
  assert.equal(r2.showReferences, false);

  // 2. Long personal/emotional message -> Dynamic LLM Chitchat (temperature: 0.6)
  let capturedTemp = null;
  const chitchatRes = await runRagQuery({
    query: 'أنا متوتر جداً ومش فاهم أي حاجة في الضرايب ولسه فاتح ورشة',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: {
      url: 'http://mock-colab',
      chatFn: async ({ temperature }) => {
        capturedTemp = temperature;
        return {
          model: 'qwen3:8b',
          content: JSON.stringify({
            answer: 'أهلاً بك وبورشتك الجديدة! اطمئن تماماً، أنا هنا علشان أبسطلك كل حاجة خطوة بخطوة.',
            suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
          })
        };
      }
    },
    hybridConfig: { enabled: false }
  });
  assert.equal(chitchatRes.intent, 'CONVERSATIONAL');
  assert.equal(capturedTemp, 0.6);
  assert.equal(chitchatRes.showDisclaimer, false);
  assert.equal(chitchatRes.showReferences, false);
  assert.equal(chitchatRes.skipAnalytics, true);

  // 3. Mixed greeting + emotion + specific tax question -> TAX_QUERY (temperature: 0.1, law-2025-penalty-cap)
  let taxTemp = null;
  const mixedTax = await runRagQuery({
    query: 'صباح الخير، أنا خايف من الغرامات، هو سقف مقابل التأخير كام؟',
    track: 'external',
    lang: 'ar',
    data: dataset,
    colabConfig: {
      url: 'http://mock-colab',
      chatFn: async ({ temperature }) => {
        taxTemp = temperature;
        return {
          model: 'qwen3:8b',
          content: JSON.stringify({
            answer: 'صباح النور، اطمئن! وفق القانون 7 لسنة 2025 لا يتجاوز مقابل التأخير 100% من أصل الضريبة.',
            deadlineAlert: null,
            suggestedQuestions: ['س1؟', 'س2؟', 'س3؟']
          })
        };
      }
    },
    hybridConfig: { enabled: false }
  });
  assert.equal(mixedTax.intent, 'TAX_QUERY');
  assert.equal(mixedTax.matchedLawId, 'law-2025-penalty-cap');
  assert.equal(taxTemp, 0.1);
  assert.equal(mixedTax.showDisclaimer, true);
  assert.equal(mixedTax.showReferences, true);
});

test('PII Redaction masks 14-digit National ID & 9-digit Tax ID and /api/transcribe sanitizes uploaded audio', async () => {
  const red = redactSensitiveTaxOrNationalId(
    'رقمي القومي ٢٩٩٠١٠١١٢٣٤٥٦٧ ورقم التسجيل الضريبي 123-456-789 وأسأل عن قانون 6 لسنة 2025 لمبيعات 20 مليون',
    'ar'
  );
  assert.equal(red.hadPii, true);
  assert.ok(red.redactedText.includes('[رقم قومي محجوب]'));
  assert.ok(red.redactedText.includes('[رقم تسجيل ضريبي محجوب]'));
  assert.ok(!red.redactedText.includes('29901011234567'));
  assert.ok(!red.redactedText.includes('123-456-789'));
  assert.ok(red.redactedText.includes('قانون 6 لسنة 2025'));

  const rootDir = path.resolve(__dirname, '..');
  const server = createStaticServer(rootDir, {
    colabUrl: '',
    groqApiKey: '',
    hybridEnabled: false,
    transcribeFn: async () => 'استفسار صوتي رقم قومي 29901011234567 عن مبيعات 3 مليون'
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'voice.mp3',
        mimeType: 'audio/mpeg',
        base64Audio: Buffer.from('fake-audio').toString('base64'),
        lang: 'ar'
      })
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.hadPii, true);
    assert.ok(!json.text.includes('29901011234567'));
    assert.ok(json.text.includes('[رقم قومي محجوب]'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/laws/upload-document extracts metadata, smart-chunks .txt/.pdf, and hot-reloads searchEngine', async () => {
  const os = await import('node:os');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eta-upload-'));
  const tmpDataDir = path.join(tmpRoot, 'backend', 'data');
  fs.mkdirSync(tmpDataDir, { recursive: true });
  fs.copyFileSync(dataPath, path.join(tmpDataDir, 'tax_laws.json'));

  const server = createStaticServer(tmpRoot, {
    colabUrl: '',
    groqApiKey: '',
    hybridEnabled: false,
    warmEmbeddingsOnStart: false,
    metadataExtractFn: async () => JSON.stringify({
      title: 'قرار وزير المالية رقم 999 لسنة 2026 بشأن تيسيرات التجارة الإلكترونية',
      effective_date: '2026-07-01',
      deadline_date: '2026-12-31'
    })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const sampleDoc = [
      'قرار وزير المالية رقم 999 لسنة 2026 بشأن تيسيرات التجارة الإلكترونية.',
      'المادة الأولى: تُمنح المتاجر الرقمية المسجلة حديثاً إعفاءً من غرامات التسجيل المتأخر حتى تاريخ 31 ديسمبر 2026.',
      'المادة الثانية: يُعمل بهذا القرار اعتباراً من 1 يوليو 2026 ويُطبق على المنصات المسجلة ببوابة مصلحة الضرائب.'
    ].join('\n');

    const form = new FormData();
    form.append('file', new Blob([sampleDoc], { type: 'text/plain' }), 'decree_999_2026.txt');

    const upRes = await fetch(`${baseUrl}/api/laws/upload-document`, {
      method: 'POST',
      body: form
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.success, true);
    assert.equal(upJson.extractedMetadata.title, 'قرار وزير المالية رقم 999 لسنة 2026 بشأن تيسيرات التجارة الإلكترونية');
    assert.equal(upJson.extractedMetadata.effective_date, '2026-07-01');
    assert.equal(upJson.extractedMetadata.deadline_date, '2026-12-31');
    assert.ok(upJson.chunksAdded >= 2);
    assert.equal(upJson.totalLaws, dataset.laws.length + upJson.chunksAdded);

    // Hot-reload verification: /api/query finds the newly uploaded law immediately without restart
    const qRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'ما هي أحكام قرار وزير المالية رقم 999 لسنة 2026 للتجارة الإلكترونية؟',
        track: 'external',
        lang: 'ar'
      })
    });
    const qJson = await qRes.json();
    assert.equal(qJson.matched, true);
    assert.ok(qJson.reference.includes('999'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
