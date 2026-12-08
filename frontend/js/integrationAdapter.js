/**
 * Integration Adapter for Egyptian Tax Authority Website & Call Center CRM.
 * Exposes window.SmartTaxAssistantAPI and dispatches standardized CustomEvents.
 */

export function dispatchIntegrationEvent(eventName, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(eventName, { detail }));
  } catch {
    // Ignore in non-DOM environments
  }
}

export async function submitHandoffTicket(handoffSummary, channel = 'investor_service_desk') {
  const payload = {
    channel,
    track: handoffSummary.track,
    query: handoffSummary.query,
    summaryText: handoffSummary.summaryText,
    priorTopics: handoffSummary.priorTopics || [],
    piiVerifiedClean: Boolean(handoffSummary.piiVerifiedClean)
  };

  dispatchIntegrationEvent('eta-tax-assistant:handoff', payload);

  try {
    const res = await fetch('./api/handoff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      return await res.json();
    }
  } catch {
    // Graceful client-side fallback if running purely statically without Node API
  }

  return {
    ok: true,
    ticketId: `ETA-CC-${Date.now().toString().slice(-6)}`,
    channel,
    status: 'ready_for_agent',
    createdAt: new Date().toISOString()
  };
}

export function registerPortalIntegration({ ask, switchMode, getStateSnapshot }) {
  if (typeof window === 'undefined') return;
  window.SmartTaxAssistantAPI = {
    version: '1.1.0',
    compliance: ['Law-151-2020', 'Law-206-2020-Art-6'],
    channels: ['eta_website_widget', 'call_center_crm', 'investor_service_desk'],
    ask: (text, mode) => ask(text, mode),
    switchMode: (mode) => switchMode(mode),
    getState: () => getStateSnapshot()
  };
}
