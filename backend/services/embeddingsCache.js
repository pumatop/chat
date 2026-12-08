import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_EMBED_URL = process.env.OLLAMA_EMBED_URL || 'http://127.0.0.1:11434/api/embed';
export const DEFAULT_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'bge-m3';
export const DEFAULT_EMBED_TIMEOUT_MS = Number(process.env.OLLAMA_EMBED_TIMEOUT_MS) || 8000;
export const DEFAULT_CACHE_INIT_TIMEOUT_MS = Number(process.env.OLLAMA_EMBED_INIT_TIMEOUT_MS) || 120000;

/**
 * Builds the canonical bilingual text representation of a tax law card for semantic embedding.
 */
export function buildLawEmbeddingText(law) {
  const parts = [
    law.question_ar,
    law.question_en,
    (law.keywords_ar || []).join(' '),
    (law.keywords_en || []).join(' '),
    law.reference_ar,
    law.reference_en,
    law.answer_ar,
    law.answer_en
  ];
  return parts.filter(Boolean).join('\n').trim();
}

/**
 * Computes a deterministic SHA-256 fingerprint for the current tax_laws.json dataset.
 */
export function computeLawsHash(data) {
  const laws = (data && data.laws) || [];
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(laws))
    .digest('hex');
}

/**
 * Calls Ollama /api/embed with the bge-m3 model.
 */
export async function callOllamaEmbed({
  input,
  embedUrl = DEFAULT_EMBED_URL,
  embedModel = DEFAULT_EMBED_MODEL,
  timeoutMs = DEFAULT_EMBED_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch implementation unavailable');
  }
  const response = await fetchImpl(embedUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: embedModel,
      input,
      keep_alive: '30m'
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Ollama embed HTTP ${response.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
  }

  const data = await response.json();
  if (!Array.isArray(data?.embeddings) || data.embeddings.length === 0) {
    throw new Error('Ollama embed returned empty embeddings');
  }
  return data.embeddings;
}

/**
 * Ensures backend/data/embeddings_cache.json matches the SHA-256 hash of tax_laws.json.
 * Returns { hash, model, embeddings } on success, or null cleanly if Ollama/bge-m3 is unavailable.
 */
export async function ensureEmbeddingsCache({
  data,
  cacheFilePath,
  embedUrl = DEFAULT_EMBED_URL,
  embedModel = DEFAULT_EMBED_MODEL,
  timeoutMs = DEFAULT_CACHE_INIT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
}) {
  const laws = (data && data.laws) || [];
  if (laws.length === 0) return null;

  const currentHash = computeLawsHash(data);

  // 1. Try reading existing cache matching exact dataset hash and model
  if (cacheFilePath && fs.existsSync(cacheFilePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
      if (
        cached &&
        cached.hash === currentHash &&
        cached.model === embedModel &&
        cached.embeddings &&
        laws.every((law) => Array.isArray(cached.embeddings[law.id]) && cached.embeddings[law.id].length > 0)
      ) {
        return cached;
      }
    } catch {
      // Corrupted cache will be regenerated
    }
  }

  // 2. Generate embeddings in compact batches via local Ollama bge-m3
  try {
    const embeddings = {};
    const batchSize = 8;
    for (let i = 0; i < laws.length; i += batchSize) {
      const slice = laws.slice(i, i + batchSize);
      const inputs = slice.map(buildLawEmbeddingText);
      const vectors = await callOllamaEmbed({
        input: inputs,
        embedUrl,
        embedModel,
        timeoutMs,
        fetchImpl
      });
      slice.forEach((law, idx) => {
        if (Array.isArray(vectors[idx])) {
          embeddings[law.id] = vectors[idx];
        }
      });
    }

    if (Object.keys(embeddings).length === 0) {
      return null;
    }

    const payload = {
      hash: currentHash,
      model: embedModel,
      updatedAt: new Date().toISOString(),
      embeddings
    };

    if (cacheFilePath) {
      fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
      fs.writeFileSync(cacheFilePath, JSON.stringify(payload), 'utf8');
    }
    return payload;
  } catch {
    // Safe fallback when Ollama is offline or bge-m3 is not pulled
    return null;
  }
}

/**
 * Generates an embedding vector for a single user query via Ollama bge-m3.
 * Returns null cleanly if Ollama or bge-m3 is unavailable so keyword search takes over.
 */
export async function embedQuerySafe(query, {
  embedUrl = DEFAULT_EMBED_URL,
  embedModel = DEFAULT_EMBED_MODEL,
  timeoutMs = DEFAULT_EMBED_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
} = {}) {
  const clean = String(query || '').trim();
  if (!clean) return null;
  try {
    const vectors = await callOllamaEmbed({
      input: clean,
      embedUrl,
      embedModel,
      timeoutMs,
      fetchImpl
    });
    return Array.isArray(vectors[0]) ? vectors[0] : null;
  } catch {
    return null;
  }
}
