const STORAGE_KEY = 'smart_tax_assistant_analytics_v1';

/**
 * Creates a fresh analytics state initialized from the JSON dataset's base frequencies.
 */
export function createInitialAnalytics(data) {
  const countsByLawId = {};
  const trackCounts = { external: 0, internal: 0 };
  const laws = (data && data.laws) || [];

  for (const law of laws) {
    const base = Number.isFinite(law.base_frequency) ? law.base_frequency : 0;
    countsByLawId[law.id] = {
      external: law.track === 'external' ? base : law.track === 'both' ? Math.ceil(base * 0.65) : 0,
      internal: law.track === 'internal' ? base : law.track === 'both' ? Math.floor(base * 0.35) : 0
    };
    trackCounts.external += countsByLawId[law.id].external;
    trackCounts.internal += countsByLawId[law.id].internal;
  }

  return {
    countsByLawId,
    trackCounts,
    blockedPiiCount: 0,
    unmatchedCount: 0,
    liveQueriesCount: 0
  };
}

export function loadAnalytics(data, storage = globalThis.localStorage) {
  const base = createInitialAnalytics(data);
  if (!storage) return base;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw);
    const mergedCounts = { ...base.countsByLawId };

    // Preserve counts for known laws, add any newly added laws from JSON automatically
    if (saved && saved.countsByLawId) {
      for (const [id, counts] of Object.entries(saved.countsByLawId)) {
        if (mergedCounts[id]) {
          mergedCounts[id] = {
            external: Math.max(mergedCounts[id].external, Number(counts.external) || 0),
            internal: Math.max(mergedCounts[id].internal, Number(counts.internal) || 0)
          };
        }
      }
    }

    let extTotal = 0;
    let intTotal = 0;
    for (const c of Object.values(mergedCounts)) {
      extTotal += c.external;
      intTotal += c.internal;
    }

    return {
      countsByLawId: mergedCounts,
      trackCounts: {
        external: extTotal + (Number(saved.unmatchedExternal) || 0),
        internal: intTotal + (Number(saved.unmatchedInternal) || 0)
      },
      blockedPiiCount: Number(saved.blockedPiiCount) || 0,
      unmatchedCount: Number(saved.unmatchedCount) || 0,
      liveQueriesCount: Number(saved.liveQueriesCount) || 0,
      unmatchedExternal: Number(saved.unmatchedExternal) || 0,
      unmatchedInternal: Number(saved.unmatchedInternal) || 0
    };
  } catch {
    return base;
  }
}

export function saveAnalytics(state, storage = globalThis.localStorage) {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function resetAnalytics(data, storage = globalThis.localStorage) {
  const fresh = createInitialAnalytics(data);
  saveAnalytics(fresh, storage);
  return fresh;
}

/**
 * Updates analytics safely without ever storing raw PII text.
 */
export function recordQueryAnalytics(state, { track, result }, storage = globalThis.localStorage) {
  if (
    !result ||
    result.isSmallTalk ||
    result.skipAnalytics ||
    result.intent === 'CONVERSATIONAL' ||
    result.intent === 'NON_TAX'
  ) {
    return state;
  }

  if (result.rejected) {
    state.blockedPiiCount += 1;
    saveAnalytics(state, storage);
    return state;
  }

  state.liveQueriesCount += 1;
  if (track === 'internal') {
    state.trackCounts.internal += 1;
  } else {
    state.trackCounts.external += 1;
  }

  if (result.matched && result.matchedLawId) {
    if (!state.countsByLawId[result.matchedLawId]) {
      state.countsByLawId[result.matchedLawId] = { external: 0, internal: 0 };
    }
    if (track === 'internal') {
      state.countsByLawId[result.matchedLawId].internal += 1;
    } else {
      state.countsByLawId[result.matchedLawId].external += 1;
    }
  } else {
    state.unmatchedCount += 1;
    if (track === 'internal') {
      state.unmatchedInternal = (state.unmatchedInternal || 0) + 1;
    } else {
      state.unmatchedExternal = (state.unmatchedExternal || 0) + 1;
    }
  }

  saveAnalytics(state, storage);
  return state;
}

/**
 * Computes ranked FAQ items for the dashboard filtered by track ('all' | 'external' | 'internal') and category.
 */
export function getTopFaqs(data, state, { trackFilter = 'all', categoryFilter = 'all', search = '' } = {}) {
  const laws = (data && data.laws) || [];
  const q = search.trim().toLowerCase();

  return laws
    .filter((law) => {
      if (trackFilter !== 'all' && law.track !== trackFilter && law.track !== 'both') return false;
      if (categoryFilter !== 'all' && law.category !== categoryFilter) return false;
      if (q) {
        const hay = `${law.question_ar} ${law.question_en} ${law.reference_ar} ${law.reference_en}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .map((law) => {
      const c = state.countsByLawId[law.id] || { external: 0, internal: 0 };
      const count = trackFilter === 'external'
        ? c.external
        : trackFilter === 'internal'
          ? c.internal
          : c.external + c.internal;
      return {
        law,
        externalCount: c.external,
        internalCount: c.internal,
        totalCount: count
      };
    })
    .sort((a, b) => b.totalCount - a.totalCount);
}
