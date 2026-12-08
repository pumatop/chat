import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';

import { detectSensitiveTaxOrNationalId, redactSensitiveTaxOrNationalId } from './services/piiGuard.js';
import {
  extractDocumentText,
  extractMetadataFromText,
  smartChunkLegalText
} from './services/documentIngestor.js';
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_EMBED_URL,
  ensureEmbeddingsCache
} from './services/embeddingsCache.js';
import {
  buildSmallTalkResponse,
  detectSmallTalkIntent
} from './services/smallTalk.js';
import {
  callGroqChat,
  callOllamaChat,
  classifyIntent,
  DEFAULT_COLAB_MODEL,
  DEFAULT_COLAB_URL,
  DEFAULT_GROQ_MODEL,
  DEFAULT_GROQ_URL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_URL,
  normalizeOllamaChatUrl,
  runRagQuery
} from './services/ragService.js';
export { classifyIntent };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Loads key=value pairs from a local .env file without overriding already-set process.env keys.
 */
export function loadDotEnv(rootDir = DEFAULT_ROOT_DIR) {
  const envPath = path.join(path.resolve(rootDir), '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable .env
  }
}

loadDotEnv(DEFAULT_ROOT_DIR);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function readJsonBody(req, maxBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function loadDatasetSync(rootDir) {
  const dataFile = path.join(rootDir, 'backend', 'data', 'tax_laws.json');
  return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
}

const ALLOWED_SHARED_SERVICES = new Set([
  'piiGuard.js',
  'searchEngine.js',
  'taxCalculator.js'
]);

export function createStaticServer(rootDir = DEFAULT_ROOT_DIR, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  loadDotEnv(resolvedRoot);
  const frontendDir = path.join(resolvedRoot, 'frontend');
  const servicesDir = path.join(resolvedRoot, 'backend', 'services');
  const dataFilePath = path.join(resolvedRoot, 'backend', 'data', 'tax_laws.json');
  const cacheFilePath = path.join(resolvedRoot, 'backend', 'data', 'embeddings_cache.json');
  const handoffQueue = [];
  const colabConfig = {
    url: 'colabUrl' in options ? options.colabUrl : (process.env.COLAB_OLLAMA_URL || DEFAULT_COLAB_URL),
    model: options.colabModel || process.env.COLAB_OLLAMA_MODEL || DEFAULT_COLAB_MODEL,
    timeoutMs: options.colabTimeoutMs,
    fetchImpl: options.colabFetchImpl || options.fetchImpl,
    chatFn: options.colabChatFn
  };
  const groqConfig = {
    url: options.groqUrl || process.env.GROQ_URL || DEFAULT_GROQ_URL,
    apiKey: 'groqApiKey' in options ? options.groqApiKey : (process.env.GROQ_API_KEY || ''),
    model: options.groqModel || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
    timeoutMs: options.groqTimeoutMs,
    fetchImpl: options.groqFetchImpl || options.fetchImpl,
    chatFn: options.groqChatFn
  };
  const ollamaConfig = {
    url: options.ollamaUrl || process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL,
    model: options.ollamaModel || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL,
    timeoutMs: options.ollamaTimeoutMs,
    fetchImpl: options.fetchImpl,
    chatFn: options.ollamaChatFn
  };
  const hybridConfig = {
    enabled: options.hybridEnabled !== false,
    cacheFilePath: options.cacheFilePath !== undefined ? options.cacheFilePath : cacheFilePath,
    embedUrl: options.embedUrl || process.env.OLLAMA_EMBED_URL || DEFAULT_EMBED_URL,
    embedModel: options.embedModel || process.env.OLLAMA_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    timeoutMs: options.embedTimeoutMs,
    fetchImpl: options.embedFetchImpl || options.fetchImpl,
    embedQueryFn: options.embedQueryFn,
    lawEmbeddings: options.lawEmbeddings
  };

  function triggerEmbeddingsWarmup(dataset) {
    if (!hybridConfig.enabled || !hybridConfig.cacheFilePath || options.warmEmbeddingsOnStart === false) return;
    ensureEmbeddingsCache({
      data: dataset,
      cacheFilePath: hybridConfig.cacheFilePath,
      embedUrl: hybridConfig.embedUrl,
      embedModel: hybridConfig.embedModel,
      fetchImpl: hybridConfig.fetchImpl
    }).catch(() => null);
  }

  const uploadMiddleware = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(String(file.originalname || '')).toLowerCase();
      if (ext === '.pdf' || ext === '.txt' || file.mimetype === 'application/pdf' || file.mimetype === 'text/plain') {
        cb(null, true);
      } else {
        const err = new Error('يُسمح فقط برفع ملفات بصيغة .pdf أو .txt.');
        err.statusCode = 400;
        cb(err);
      }
    }
  }).single('file');

  function runMulterSingle(req, res) {
    return new Promise((resolve, reject) => {
      uploadMiddleware(req, res, (err) => {
        if (err) reject(err);
        else resolve(req.file);
      });
    });
  }

  let cachedDataset = null;
  function getDatasetSync() {
    if (cachedDataset) return cachedDataset;
    cachedDataset = loadDatasetSync(resolvedRoot);
    return cachedDataset;
  }

  function refreshDatasetMemory(newDataset) {
    cachedDataset = newDataset;
    triggerEmbeddingsWarmup(cachedDataset);
  }

  try {
    triggerEmbeddingsWarmup(getDatasetSync());
  } catch {
    // Ignore warmup failure if data file missing in test root
  }

  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    // Integration API endpoints for Egyptian Tax Authority Website & Call Center
    if (pathname === '/api/health' && req.method === 'GET') {
      const dataset = getDatasetSync();
      const hasColab = Boolean(String(colabConfig.url || '').trim());
      const hasGroq = Boolean(String(groqConfig.apiKey || '').trim());
      sendJson(res, 200, {
        status: 'ok',
        rulesCount: (dataset.laws || []).length,
        version: dataset.meta?.version || '1.1.0',
        privacyCompliance: 'Law No. 151 of 2020 & Law No. 206 of 2020 Art. 6',
        rag: {
          primaryProvider: hasColab ? 'colab' : (hasGroq ? 'groq' : 'ollama'),
          colabConfigured: hasColab,
          colabModel: colabConfig.model,
          colabEndpoint: hasColab ? colabConfig.url : null,
          groqConfigured: hasGroq,
          groqModel: groqConfig.model,
          ollamaModel: ollamaConfig.model,
          ollamaEndpoint: ollamaConfig.url,
          hybridSearch: {
            enabled: hybridConfig.enabled,
            embedModel: hybridConfig.embedModel,
            cacheReady: Boolean(hybridConfig.cacheFilePath && fs.existsSync(hybridConfig.cacheFilePath))
          }
        }
      });
      return;
    }

    if ((pathname === '/api/laws' || pathname === '/data/tax_laws.json') && req.method === 'GET') {
      const dataset = getDatasetSync();
      triggerEmbeddingsWarmup(dataset);
      sendJson(res, 200, dataset);
      return;
    }

    if (pathname === '/api/laws/upload-document' && req.method === 'POST') {
      try {
        const file = await runMulterSingle(req, res);
        if (!file) {
          sendJson(res, 400, { error: 'يرجى إرفاق ملف بصيغة .pdf أو .txt.' });
          return;
        }
        const fullText = await extractDocumentText(file);

        const metaMessages = (excerpt) => ([
          {
            role: 'system',
            content: 'Extract legal metadata from the Arabic/English tax document excerpt. Return ONLY valid JSON with exact keys: title (official law/decree name, number, and year), effective_date (YYYY-MM-DD or today if absent), deadline_date (YYYY-MM-DD if a specific expiry deadline exists, or null if permanent).'
          },
          { role: 'user', content: excerpt }
        ]);

        const llmExtractFn = typeof options.metadataExtractFn === 'function'
          ? options.metadataExtractFn
          : async (excerpt) => {
              const msgs = metaMessages(excerpt);
              const colabChatUrl = normalizeOllamaChatUrl(colabConfig.url);
              if (colabChatUrl) {
                const r = await callOllamaChat({
                  url: colabChatUrl,
                  model: colabConfig.model,
                  messages: msgs,
                  temperature: 0,
                  numPredict: 200,
                  timeoutMs: 20000
                });
                return r.content;
              }
              if (String(groqConfig.apiKey || '').trim()) {
                const r = await callGroqChat({
                  url: groqConfig.url,
                  apiKey: groqConfig.apiKey,
                  model: groqConfig.model,
                  messages: msgs,
                  temperature: 0,
                  maxTokens: 200
                });
                return r.content;
              }
              const r = await callOllamaChat({
                url: ollamaConfig.url,
                model: ollamaConfig.model,
                messages: msgs,
                temperature: 0,
                numPredict: 180,
                timeoutMs: 12000
              });
              return r.content;
            };

        const extractedMetadata = await extractMetadataFromText(fullText, file.originalname, llmExtractFn);
        const newCards = smartChunkLegalText(fullText, extractedMetadata);

        const dataset = loadDatasetSync(resolvedRoot);
        dataset.laws = [...(dataset.laws || []), ...newCards];
        dataset.meta = dataset.meta || {};
        dataset.meta.last_updated = new Date().toISOString().slice(0, 10);
        fs.writeFileSync(dataFilePath, JSON.stringify(dataset, null, 2), 'utf8');
        refreshDatasetMemory(dataset);

        sendJson(res, 200, {
          success: true,
          extractedMetadata,
          chunksAdded: newCards.length,
          totalLaws: dataset.laws.length
        });
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { error: err?.message || 'Document upload failed' });
      }
      return;
    }

    if (pathname === '/api/query' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const queryText = String(body.query || '');
        const track = body.track === 'internal' ? 'internal' : 'external';
        const lang = body.lang === 'en' ? 'en' : 'ar';
        const dataset = getDatasetSync();

        // Step 1: Immediate PII Guard check before any retrieval or LLM call (Law 151/2020)
        const piiCheck = detectSensitiveTaxOrNationalId(queryText);
        if (piiCheck.blocked) {
          const blockedResult = await runRagQuery({
            query: queryText,
            track,
            lang,
            data: dataset,
            chatHistory: Array.isArray(body.chatHistory) ? body.chatHistory : [],
            history: Array.isArray(body.history) ? body.history : [],
            colabConfig,
            groqConfig,
            ollamaConfig
          });
          sendJson(res, 200, blockedResult);
          return;
        }

        // Step 2: 4-Way Intent Router (CONVERSATIONAL, TAX_QUERY, TAX_UNCOVERED, NON_TAX) + Hybrid Search + LLM cascade
        const result = await runRagQuery({
          query: queryText,
          track,
          lang,
          data: dataset,
          chatHistory: Array.isArray(body.chatHistory) ? body.chatHistory : [],
          history: Array.isArray(body.history) ? body.history : [],
          colabConfig,
          groqConfig,
          ollamaConfig,
          hybridConfig
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (pathname === '/api/transcribe' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 12_000_000);
        const fileName = String(body.fileName || 'audio.mp3');
        const mimeType = String(body.mimeType || 'audio/mpeg');
        const base64Audio = String(body.base64Audio || '');
        const lang = body.lang === 'en' ? 'en' : 'ar';
        if (!base64Audio) {
          sendJson(res, 400, { error: 'Missing base64Audio' });
          return;
        }

        let rawTranscript = '';
        if (typeof options.transcribeFn === 'function') {
          rawTranscript = await options.transcribeFn({ fileName, mimeType, base64Audio, lang });
        } else {
          const apiKey = String(groqConfig.apiKey || '').trim();
          if (!apiKey) {
            sendJson(res, 503, {
              error: lang === 'ar'
                ? 'تحويل الملفات الصوتية المرفوعة غير مفعّل بدون مفتاح Groq Whisper؛ يمكنك استخدام الميكروفون المباشر.'
                : 'Uploaded audio transcription requires GROQ_API_KEY; please use the live microphone.'
            });
            return;
          }
          const audioBuffer = Buffer.from(base64Audio, 'base64');
          const form = new FormData();
          form.append('file', new Blob([audioBuffer], { type: mimeType }), fileName);
          form.append('model', 'whisper-large-v3-turbo');
          form.append('language', lang === 'en' ? 'en' : 'ar');

          const fetchImpl = options.fetchImpl || globalThis.fetch;
          const trRes = await fetchImpl('https://api.groq.com/openai/v1/audio/transcriptions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
            signal: AbortSignal.timeout(30000)
          });
          if (!trRes.ok) {
            const errTxt = await trRes.text().catch(() => '');
            sendJson(res, 502, { error: `Transcription HTTP ${trRes.status}: ${errTxt.slice(0, 120)}` });
            return;
          }
          const trJson = await trRes.json();
          rawTranscript = String(trJson?.text || '').trim();
        }

        const sanitized = redactSensitiveTaxOrNationalId(rawTranscript, lang);
        sendJson(res, 200, {
          ok: true,
          text: sanitized.redactedText,
          hadPii: sanitized.hadPii,
          redactionsCount: sanitized.redactionsCount
        });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (pathname === '/api/handoff' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const summaryText = String(body.summaryText || '');
        const queryText = String(body.query || '');
        if (detectSensitiveTaxOrNationalId(summaryText).blocked || detectSensitiveTaxOrNationalId(queryText).blocked) {
          sendJson(res, 422, {
            error: 'Handoff rejected: National ID or Tax Registration Number detected (Law 151/2020).'
          });
          return;
        }
        const ticket = {
          ok: true,
          ticketId: `ETA-CC-${String(handoffQueue.length + 1001)}`,
          channel: String(body.channel || 'call_center_crm'),
          track: body.track === 'internal' ? 'internal' : 'external',
          summaryText,
          status: 'queued_for_agent',
          createdAt: new Date().toISOString()
        };
        handoffQueue.push(ticket);
        sendJson(res, 201, ticket);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    // Serve approved shared backend domain modules read-only for browser UI
    if (pathname.startsWith('/services/') && req.method === 'GET') {
      const fileName = pathname.slice('/services/'.length);
      if (!ALLOWED_SHARED_SERVICES.has(fileName)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const servicePath = path.join(servicesDir, fileName);
      fs.readFile(servicePath, (err, content) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        res.end(content);
      });
      return;
    }

    // Static file serving strictly from frontend/
    let relativePath = pathname === '/' ? '/index.html' : pathname;
    const safePath = path.normalize(relativePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(frontendDir, safePath);

    if (!fullPath.startsWith(frontendDir)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, content) => {
      if (err) {
        const status = err.code === 'ENOENT' ? 404 : 500;
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(status === 404 ? 'Not Found' : 'Internal Server Error');
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': ext === '.json' ? 'no-store' : 'no-cache'
      });
      res.end(content);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createStaticServer(DEFAULT_ROOT_DIR);
  server.listen(PORT, HOST, () => {
    console.log(`Smart Tax Assistant running at http://${HOST}:${PORT}`);
  });
}
