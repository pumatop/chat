import { TRANSLATIONS, formatEffectiveDate } from './i18n.js';
import { detectSensitiveTaxOrNationalId, redactSensitiveTaxOrNationalId } from '/services/piiGuard.js';
import { answerQuery, getWelcomeCards } from '/services/searchEngine.js';
import { estimateLaw6Tax } from '/services/taxCalculator.js';
import {
  submitHandoffTicket,
  registerPortalIntegration,
  dispatchIntegrationEvent
} from './integrationAdapter.js';
import {
  loadAnalytics,
  resetAnalytics,
  recordQueryAnalytics,
  getTopFaqs
} from './analytics.js';

const state = {
  lang: 'ar',
  activeMode: 'external', // 'external' | 'internal'
  sidebarCollapsed: true, // Starts in Gemini minimalist slim icon-rail mode on desktop
  data: null,
  analytics: null,
  chats: {
    external: [],
    internal: []
  },
  pendingAttachment: null, // { name, extractedText, isImageOrPdf }
  isRecording: false,
  recognition: null,
  dashboardFilters: {
    track: 'all',
    category: 'all',
    search: ''
  }
};

const els = {};

function cacheElements() {
  const ids = [
    'workspace-shell', 'sidebar', 'sidebar-backdrop',
    'sidebar-collapse-btn', 'sidebar-expand-btn',
    'brand-title', 'brand-tag', 'new-chat-btn', 'new-chat-label',
    'mode-section-label', 'mode-external-btn', 'mode-internal-btn',
    'mode-ext-title', 'mode-ext-sub', 'mode-int-title', 'mode-int-sub',
    'tools-section-label', 'open-dashboard-btn', 'open-dashboard-label',
    'open-estimator-btn', 'open-estimator-label',
    'reload-json-btn', 'reload-json-label', 'json-laws-pill',
    'lang-toggle-btn', 'lang-toggle-label',
    'chat-workspace', 'welcome-dock-extras', 'pill-mode-ext', 'pill-mode-int',
    'active-mode-pill', 'active-mode-text', 'toast-status',
    'chat-scroll-area', 'welcome-screen', 'welcome-greeting', 'welcome-subtitle',
    'welcome-cards-grid', 'chat-thread',
    'attachment-bar', 'attachment-name', 'remove-attachment-btn',
    'prompt-form', 'ocr-file-input', 'prompt-input',
    'attach-ocr-btn', 'attach-ocr-label', 'voice-btn', 'voice-status-dot',
    'send-btn',
    'dashboard-modal', 'dash-title', 'dash-subtitle', 'close-dashboard-btn',
    'kpi-total-label', 'kpi-total-value', 'kpi-ext-label', 'kpi-ext-value',
    'kpi-int-label', 'kpi-int-value', 'kpi-pii-label', 'kpi-pii-value',
    'filter-track-label', 'dash-track-filter', 'opt-track-all', 'opt-track-ext', 'opt-track-int',
    'filter-cat-label', 'dash-cat-filter', 'dash-search-input',
    'top-faq-heading', 'top-faq-list', 'cat-breakdown-heading', 'category-breakdown-list',
    'json-guide-heading', 'json-guide-desc', 'open-json-modal-btn', 'reset-stats-btn',
    'estimator-modal', 'est-modal-title', 'est-modal-subtitle', 'close-estimator-btn',
    'close-estimator-btn-2', 'est-turnover-label', 'est-turnover-input', 'est-presets',
    'est-result-box', 'est-ask-chat-btn',
    'json-modal', 'close-json-modal-btn', 'close-json-modal-btn-2',
    'json-template-preview', 'copy-json-template-btn',
    'upload-doc-modal', 'upload-doc-title', 'upload-doc-subtitle',
    'close-upload-doc-btn', 'close-upload-doc-btn-2', 'upload-dropzone',
    'upload-doc-input', 'upload-dropzone-label', 'upload-selected-file',
    'upload-doc-loading', 'upload-doc-loading-text', 'upload-doc-error',
    'upload-doc-result', 'upload-doc-submit-btn'
  ];

  for (const id of ids) {
    els[id] = document.getElementById(id);
  }
}

function getStrings() {
  return TRANSLATIONS[state.lang];
}

let toastTimer = null;
function showToast(message) {
  clearTimeout(toastTimer);
  els['toast-status'].textContent = message;
  els['toast-status'].hidden = false;
  toastTimer = setTimeout(() => {
    els['toast-status'].hidden = true;
  }, 2800);
}

async function fetchTaxLaws() {
  const response = await fetch(`./data/tax_laws.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

function autoResizeTextarea() {
  const ta = els['prompt-input'];
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 170)}px`;
}

function syncSidebarResponsive() {
  const isMobile = window.innerWidth <= 860;
  els['workspace-shell'].classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  els['sidebar-backdrop'].hidden = !(isMobile && !state.sidebarCollapsed);
}

function applyTranslations() {
  const t = getStrings();
  const isAr = state.lang === 'ar';
  document.documentElement.lang = state.lang;
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';
  document.title = isAr
    ? 'المساعد الضريبي الذكي | Smart Tax Assistant'
    : 'Smart Tax Assistant | المساعد الضريبي الذكي';

  els['brand-title'].textContent = t.brandTitle;
  if (els['brand-tag']) els['brand-tag'].textContent = t.brandTag;
  els['new-chat-label'].textContent = t.sidebar.newChat;
  els['mode-section-label'].textContent = t.sidebar.modeSectionLabel;
  els['mode-ext-title'].textContent = t.sidebar.modeExternalTitle;
  els['mode-ext-sub'].textContent = t.sidebar.modeExternalSub;
  els['mode-int-title'].textContent = t.sidebar.modeInternalTitle;
  els['mode-int-sub'].textContent = t.sidebar.modeInternalSub;
  els['tools-section-label'].textContent = t.sidebar.toolsSectionLabel;
  els['open-dashboard-label'].textContent = t.sidebar.openDashboard;
  els['open-estimator-label'].textContent = t.sidebar.openEstimator;
  els['reload-json-label'].textContent = t.sidebar.reloadJson;
  els['lang-toggle-label'].textContent = t.langSwitch;

  els['sidebar-collapse-btn'].title = t.sidebar.collapse;
  els['sidebar-expand-btn'].title = t.sidebar.expand;

  // Mode state in topbar & prompt box
  const isInternal = state.activeMode === 'internal';
  els['mode-external-btn'].classList.toggle('active', !isInternal);
  els['mode-external-btn'].setAttribute('aria-checked', String(!isInternal));
  els['mode-internal-btn'].classList.toggle('active', isInternal);
  els['mode-internal-btn'].setAttribute('aria-checked', String(isInternal));

  if (els['pill-mode-ext'] && els['pill-mode-int']) {
    els['pill-mode-ext'].textContent = isAr ? 'دردشة الممول' : 'Taxpayer Chat';
    els['pill-mode-int'].textContent = isAr ? 'مسار الموظفين' : 'Staff Track';
    els['pill-mode-ext'].classList.toggle('active', !isInternal);
    els['pill-mode-int'].classList.toggle('active', isInternal);
  }

  els['active-mode-pill'].className = `active-mode-pill ${state.activeMode}`;
  els['active-mode-text'].textContent = isInternal
    ? `${t.sidebar.modeInternalTitle} — ${t.sidebar.modeInternalSub}`
    : `${t.sidebar.modeExternalTitle} — ${t.sidebar.modeExternalSub}`;

  els['welcome-greeting'].textContent = isInternal ? t.welcome.internalGreeting : t.welcome.externalGreeting;
  els['welcome-subtitle'].textContent = isInternal ? t.welcome.internalSubtitle : t.welcome.externalSubtitle;

  els['prompt-input'].placeholder = isInternal ? t.chat.placeholderInternal : t.chat.placeholderExternal;
  els['attach-ocr-btn'].title = t.chat.attachTooltip;
  els['voice-btn'].title = state.isRecording ? t.chat.voiceListening : t.chat.voiceTooltip;
  els['send-btn'].title = t.chat.sendTooltip;
  els['send-btn'].classList.toggle('internal-mode', isInternal);

  // Dashboard modal labels
  els['dash-title'].textContent = t.dashboard.title;
  els['dash-subtitle'].textContent = t.dashboard.subtitle;
  els['kpi-total-label'].textContent = t.dashboard.totalQueries;
  els['kpi-ext-label'].textContent = t.dashboard.externalShare;
  els['kpi-int-label'].textContent = t.dashboard.internalShare;
  els['kpi-pii-label'].textContent = t.dashboard.blockedPii;
  els['filter-track-label'].textContent = t.dashboard.filterTrackLabel;
  els['opt-track-all'].textContent = t.dashboard.filterAll;
  els['opt-track-ext'].textContent = t.dashboard.filterExternal;
  els['opt-track-int'].textContent = t.dashboard.filterInternal;
  els['filter-cat-label'].textContent = t.dashboard.filterCategoryLabel;
  els['dash-search-input'].placeholder = t.dashboard.searchPlaceholder;
  els['top-faq-heading'].textContent = t.dashboard.topQuestionsTitle;
  els['cat-breakdown-heading'].textContent = t.dashboard.categoryBreakdownTitle;
  if (els['json-guide-heading']) els['json-guide-heading'].textContent = t.dashboard.jsonGuideTitle;
  if (els['json-guide-desc']) els['json-guide-desc'].textContent = t.dashboard.jsonGuideDesc;
  if (els['open-json-modal-btn']) els['open-json-modal-btn'].textContent = t.dashboard.viewJsonBtn;
  if (els['reset-stats-btn']) els['reset-stats-btn'].textContent = t.dashboard.resetStatsBtn;
  if (els['copy-json-template-btn']) els['copy-json-template-btn'].textContent = t.dashboard.copyTemplate;
  if (els['close-json-modal-btn-2']) els['close-json-modal-btn-2'].textContent = t.dashboard.closeModal;

  // Estimator modal labels
  els['est-modal-title'].textContent = t.estimator.title;
  els['est-modal-subtitle'].textContent = t.estimator.subtitle;
  els['est-turnover-label'].textContent = t.estimator.turnoverLabel;
  els['est-ask-chat-btn'].textContent = t.estimator.askInChat;
  els['close-estimator-btn-2'].textContent = t.estimator.close;
  if (!els['estimator-modal'].hidden) {
    renderEstimatorModal();
  }

  if (state.data) {
    if (els['json-laws-pill']) els['json-laws-pill'].textContent = String((state.data.laws || []).length);
  }
}

function renderWelcomeCards() {
  const grid = els['welcome-cards-grid'];
  if (!grid) return;
  grid.innerHTML = '';
  if (!state.data) return;

  const cards = getWelcomeCards(state.data, state.activeMode, state.lang);
  for (const cardData of cards) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'welcome-card';

    const badge = document.createElement('span');
    badge.className = 'welcome-card-badge';
    badge.textContent = cardData.badge;

    const title = document.createElement('span');
    title.className = 'welcome-card-title';
    title.textContent = cardData.question;

    btn.append(badge, title);
    btn.addEventListener('click', () => sendQuery(cardData.question));
    grid.appendChild(btn);
  }
}

function createGuidanceListCard(title, items, ordered = false) {
  const card = document.createElement('div');
  card.className = 'guidance-card';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const list = document.createElement(ordered ? 'ol' : 'ul');
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    list.appendChild(li);
  }
  card.append(heading, list);
  return card;
}

function buildBotResponseNode(entry, mode) {
  const t = getStrings();
  const result = entry.isLoading
    ? null
    : (entry.result || answerQuery({
      query: entry.query,
      track: mode,
      lang: state.lang,
      data: state.data,
      chatHistory: entry.historySnapshot || []
    }));

  const wrapper = document.createElement('div');
  wrapper.className = 'bot-response';

  // Header row with minimal avatar
  const header = document.createElement('div');
  header.className = 'bot-header';
  const avatar = document.createElement('span');
  avatar.className = `bot-avatar ${result?.rejected ? 'rejected' : mode}`;
  avatar.textContent = result?.rejected ? '!' : (mode === 'internal' ? 'IS' : 'AI');
  const label = document.createElement('span');
  label.textContent = mode === 'internal' ? t.chat.assistantInternalLabel : t.chat.assistantExternalLabel;
  header.append(avatar, label);

  if (!entry.isLoading && result && !result.rejected && result.llm) {
    const modelName = result.llm.model || 'qwen2.5:1.5b';
    if (result.llm.used) {
      const llmBadge = document.createElement('span');
      const isColab = result.llm.provider === 'colab';
      const isGroq = result.llm.provider === 'groq';
      llmBadge.className = `llm-source-badge ${result.llm.fallback ? 'llm-fallback' : 'llm-live'}`;
      llmBadge.title = state.lang === 'ar'
        ? (result.llm.statusLabelAr || '')
        : (result.llm.statusLabelEn || '');
      const prefix = isColab
        ? (t.chat.llmColabBadge || 'Colab')
        : isGroq
          ? t.chat.llmGroqBadge
          : (result.llm.fallback ? t.chat.llmFallbackOllamaBadge : t.chat.llmBadgePrefix);
      llmBadge.textContent = `${prefix} (${modelName})`;
      header.appendChild(llmBadge);
    } else if (result.llm.fallback) {
      const fbBadge = document.createElement('span');
      fbBadge.className = 'llm-source-badge llm-fallback';
      fbBadge.textContent = t.chat.llmFallbackBadge;
      header.appendChild(fbBadge);
    }
  }

  wrapper.appendChild(header);

  const body = document.createElement('div');
  body.className = 'bot-body';

  if (entry.isLoading) {
    const loader = document.createElement('div');
    loader.className = 'thinking-indicator';
    loader.setAttribute('role', 'status');
    const dots = document.createElement('span');
    dots.className = 'thinking-dots';
    dots.innerHTML = '<span></span><span></span><span></span>';
    const textSpan = document.createElement('span');
    textSpan.textContent = t.chat.thinkingStatus;
    loader.append(dots, textSpan);
    body.appendChild(loader);
    wrapper.appendChild(body);
    return wrapper;
  }

  if (result.llm?.fallback) {
    const fbNotice = document.createElement('div');
    fbNotice.className = 'llm-fallback-notice';
    fbNotice.textContent = state.lang === 'ar'
      ? (result.llm.statusLabelAr || t.chat.llmFallbackBadge)
      : (result.llm.statusLabelEn || t.chat.llmFallbackBadge);
    body.appendChild(fbNotice);
  }

  if (result.rejected) {
    const rejBox = document.createElement('div');
    rejBox.className = 'bot-rejected-box';
    const rejTitle = document.createElement('div');
    rejTitle.className = 'bot-rejected-title';
    rejTitle.textContent = `⚠ ${t.chat.rejectedTitle}`;
    const rejText = document.createElement('div');
    rejText.setAttribute('dir', 'auto');
    rejText.textContent = result.answer;
    rejBox.append(rejTitle, rejText);
    body.appendChild(rejBox);
  } else {
    // Prominent Expired Deadline Banner at top of response
    if ((result.isExpired || result.isDeadlineExpired) && (result.deadlineAlert || result.deadlineDate)) {
      const alertBox = document.createElement('div');
      alertBox.className = 'deadline-alert-box';
      const alertText = document.createElement('span');
      alertText.textContent = result.deadlineAlert
        ? `⚠️ ${result.deadlineAlert}`
        : `⚠️ انتهت مهلة الاستفادة من هذا التيسير بتاريخ ${result.deadlineDate}`;
      alertBox.appendChild(alertText);
      body.appendChild(alertBox);
    }

    const prose = document.createElement('p');
    prose.className = 'bot-answer-prose';
    prose.setAttribute('dir', 'auto');
    prose.textContent = result.answer;
    body.appendChild(prose);
  }

  // Advisory Law 6/2025 Tax Estimate strip (when triggered)
  if (result.taxEstimate && result.taxEstimate.eligible) {
    const est = result.taxEstimate;
    const fmt = (n) => Number(n).toLocaleString(state.lang === 'ar' ? 'ar-EG' : 'en-US');
    const strip = document.createElement('div');
    strip.className = 'tax-est-strip';

    const cells = [
      [t.chat.estTurnoverLabel, `${fmt(est.turnover)} ${t.chat.estCurrency}`],
      [t.chat.estRateLabel, est.rateLabel],
      [t.chat.estTaxLabel, `${fmt(est.estimatedTax)} ${t.chat.estCurrency}`]
    ];
    for (const [lbl, val] of cells) {
      const cell = document.createElement('div');
      cell.className = 'tax-est-cell';
      const sp = document.createElement('span');
      sp.textContent = lbl;
      const st = document.createElement('strong');
      st.textContent = val;
      cell.append(sp, st);
      strip.appendChild(cell);
    }
    body.appendChild(strip);
  }

  // Structured Guidance (Conditions, Required Documents, Action Steps)
  const hasStructured = (result.conditions?.length || result.documents?.length || result.steps?.length);
  if (hasStructured) {
    const grid = document.createElement('div');
    grid.className = 'guidance-grid';
    if (result.conditions?.length) {
      grid.appendChild(createGuidanceListCard(t.chat.conditionsLabel, result.conditions, false));
    }
    if (result.documents?.length) {
      grid.appendChild(createGuidanceListCard(t.chat.documentsLabel, result.documents, false));
    }
    if (result.steps?.length) {
      grid.appendChild(createGuidanceListCard(t.chat.stepsLabel, result.steps, true));
    }
    body.appendChild(grid);
  }

  // Guidance Route tailored to activity/status
  if (result.guidanceRoute) {
    const routeBox = document.createElement('div');
    routeBox.className = 'guidance-route-box';
    routeBox.textContent = result.guidanceRoute;
    body.appendChild(routeBox);
  }

  // Clarifying Questions & Staff Escalation Handoff when uncovered
  if (result.needsEscalation) {
    if (result.clarifyingQuestions?.length) {
      const clarBox = document.createElement('div');
      clarBox.className = 'clarifying-box';
      const clarTitle = document.createElement('strong');
      clarTitle.textContent = t.chat.clarifyingLabel;
      const clarList = document.createElement('ul');
      clarList.className = 'clarifying-list';
      for (const q of result.clarifyingQuestions) {
        const li = document.createElement('li');
        li.textContent = q;
        clarList.appendChild(li);
      }
      clarBox.append(clarTitle, clarList);
      body.appendChild(clarBox);
    }

    if (result.handoffSummary) {
      const hCard = document.createElement('div');
      hCard.className = 'handoff-card';

      const hTitle = document.createElement('div');
      hTitle.className = 'handoff-title';
      hTitle.textContent = t.chat.handoffTitle;

      const hPre = document.createElement('pre');
      hPre.className = 'handoff-summary-pre';
      hPre.textContent = result.handoffSummary.summaryText;

      const hActions = document.createElement('div');
      hActions.className = 'handoff-actions';

      const hBtn = document.createElement('button');
      hBtn.type = 'button';
      hBtn.className = 'btn-primary-sm';
      hBtn.textContent = t.chat.handoffBtn;

      const ticketStatus = document.createElement('span');
      ticketStatus.className = 'handoff-ticket-badge';
      if (entry.handoffTicketId) {
        ticketStatus.textContent = `${t.chat.handoffConfirmed} ${entry.handoffTicketId}`;
        hBtn.disabled = true;
      } else {
        ticketStatus.hidden = true;
      }

      hBtn.addEventListener('click', async () => {
        hBtn.disabled = true;
        const ticket = await submitHandoffTicket(result.handoffSummary, mode === 'internal' ? 'investor_service_desk' : 'call_center_crm');
        entry.handoffTicketId = ticket.ticketId;
        ticketStatus.textContent = `${getStrings().chat.handoffConfirmed} ${ticket.ticketId}`;
        ticketStatus.hidden = false;
      });

      hActions.append(hBtn, ticketStatus);
      hCard.append(hTitle, hPre, hActions);
      body.appendChild(hCard);
    }
  }

  // Internal staff procedural note
  if (result.internalNote && mode === 'internal') {
    const noteBox = document.createElement('div');
    noteBox.className = 'bot-internal-note';
    const noteTitle = document.createElement('strong');
    noteTitle.textContent = t.chat.internalNoteLabel;
    const noteText = document.createElement('span');
    noteText.textContent = result.internalNote;
    noteBox.append(noteTitle, noteText);
    body.appendChild(noteBox);
  }

  // Active Deadline Info (when not expired) + Available Alternative
  if (!(result.isExpired || result.isDeadlineExpired) && (result.deadlineAlert || result.deadlineDate)) {
    const alertBox = document.createElement('div');
    alertBox.className = 'deadline-alert-box deadline-active';
    const alertText = document.createElement('span');
    alertText.textContent = result.deadlineAlert
      ? `📅 ${result.deadlineAlert}`
      : (state.lang === 'ar'
        ? `📅 مهلة الاستفادة سارية حتى تاريخ ${result.deadlineDate}`
        : `📅 Active until ${result.deadlineDate}`);
    alertBox.appendChild(alertText);
    body.appendChild(alertBox);
  }

  if (result.alternative) {
    const altBox = document.createElement('div');
    altBox.className = 'alternative-box';
    const altTitle = document.createElement('strong');
    altTitle.textContent = t.chat.alternativeLabel;
    const altText = document.createElement('span');
    altText.textContent = result.alternative;
    altBox.append(altTitle, altText);
    body.appendChild(altBox);
  }

  // Sleek footer bar: Reference (+ Official Link) & Effective Date (respects showReferences from Intent Router)
  const showReferences = result.showReferences !== undefined
    ? Boolean(result.showReferences)
    : !result.isSmallTalk;
  if (showReferences && result.reference) {
    const metaBar = document.createElement('div');
    metaBar.className = 'bot-meta-bar';

    const refChip = document.createElement('div');
    refChip.className = 'bot-meta-chip';
    const refLbl = document.createElement('span');
    refLbl.className = 'bot-meta-label';
    refLbl.textContent = `${t.chat.referenceLabel}:`;
    const refVal = document.createElement('span');
    refVal.className = 'bot-meta-value';
    refVal.textContent = result.reference;
    refChip.append(refLbl, refVal);

    if (result.referenceUrl) {
      const link = document.createElement('a');
      link.href = result.referenceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'official-source-link';
      link.textContent = t.chat.officialSourceLink;
      refChip.appendChild(link);
    }

    const dateChip = document.createElement('div');
    dateChip.className = 'bot-meta-chip';
    const dateLbl = document.createElement('span');
    dateLbl.className = 'bot-meta-label';
    dateLbl.textContent = `${t.chat.effectiveDateLabel}:`;
    const dateVal = document.createElement('span');
    dateVal.className = 'bot-meta-value';
    dateVal.textContent = formatEffectiveDate(result.effectiveDate, state.lang);
    dateChip.append(dateLbl, dateVal);

    metaBar.append(refChip, dateChip);
    body.appendChild(metaBar);
  }

  // Advisory Non-Binding Disclaimer (respects showDisclaimer from Intent Router)
  const showDisclaimer = result.showDisclaimer !== undefined
    ? Boolean(result.showDisclaimer)
    : !result.isSmallTalk;
  if (showDisclaimer && result.disclaimer) {
    const disclaimer = document.createElement('div');
    disclaimer.className = 'bot-disclaimer';
    disclaimer.textContent = result.disclaimer;
    body.appendChild(disclaimer);
  }

  // 3 Clickable Follow-up Suggestions
  const followups = document.createElement('div');
  followups.className = 'bot-followups';
  const fLabel = document.createElement('span');
  fLabel.className = 'followups-label';
  fLabel.textContent = t.chat.suggestedTitle;
  const fRow = document.createElement('div');
  fRow.className = 'followups-row';

  for (const qText of result.suggestedQuestions.slice(0, 3)) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'followup-pill';
    pill.setAttribute('dir', 'auto');
    pill.textContent = qText;
    pill.addEventListener('click', () => sendQuery(qText));
    fRow.appendChild(pill);
  }

  followups.append(fLabel, fRow);
  body.appendChild(followups);

  wrapper.appendChild(body);
  return wrapper;
}

function renderActiveThread() {
  const mode = state.activeMode;
  const messages = state.chats[mode];
  const isEmpty = messages.length === 0;

  els['welcome-screen'].hidden = !isEmpty;
  els['chat-thread'].hidden = isEmpty;
  if (els['chat-workspace']) {
    els['chat-workspace'].classList.toggle('is-welcome-state', isEmpty);
  }
  if (els['welcome-dock-extras']) {
    els['welcome-dock-extras'].hidden = !isEmpty;
  }

  if (isEmpty) {
    renderWelcomeCards();
    return;
  }

  const thread = els['chat-thread'];
  thread.innerHTML = '';
  const lastMsg = messages[messages.length - 1];
  thread.classList.toggle('is-loading-turn', Boolean(lastMsg && lastMsg.isLoading));
  let lastUserRow = null;

  for (const entry of messages) {
    // User Bubble
    const userRow = document.createElement('div');
    userRow.className = 'msg-row msg-user';
    lastUserRow = userRow;

    if (entry.attachmentName) {
      const attTag = document.createElement('span');
      attTag.className = 'msg-attachment-tag';
      attTag.textContent = `📎 ${entry.attachmentName}`;
      userRow.appendChild(attTag);
    }

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble-user';
    bubble.setAttribute('dir', 'auto');
    bubble.textContent = entry.displayUserText;
    userRow.appendChild(bubble);
    thread.appendChild(userRow);

    // Assistant Response
    const botRow = document.createElement('div');
    botRow.className = 'msg-row msg-bot';
    botRow.appendChild(buildBotResponseNode(entry, mode));
    thread.appendChild(botRow);
  }

  if (lastUserRow) {
    const scrollArea = els['chat-scroll-area'];
    requestAnimationFrame(() => {
      const targetTop = Math.max(0, lastUserRow.offsetTop - scrollArea.offsetTop - 14);
      if (typeof scrollArea.scrollTo === 'function') {
        scrollArea.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        scrollArea.scrollTop = targetTop;
      }
    });
  }
}

function updateSendButtonVisibility() {
  if (!els['send-btn']) return;
  const hasText = Boolean(els['prompt-input'] && els['prompt-input'].value.trim().length > 0);
  const hasAttachment = Boolean(state.pendingAttachment);
  const hasVoice = Boolean(state.isRecording);
  els['send-btn'].hidden = !(hasText || hasAttachment || hasVoice);
}

function clearAttachment() {
  state.pendingAttachment = null;
  els['ocr-file-input'].value = '';
  els['attachment-bar'].hidden = true;
  els['attachment-name'].textContent = '';
  updateSendButtonVisibility();
}

async function sendQuery(explicitText = null) {
  if (!state.data) return;
  const t = getStrings();
  const mode = state.activeMode;

  const rawInput = explicitText !== null ? explicitText : els['prompt-input'].value;
  let combinedQuery = (rawInput || '').trim();
  const attachment = explicitText === null ? state.pendingAttachment : null;

  if (!combinedQuery && attachment) {
    combinedQuery = attachment.extractedText
      ? attachment.extractedText.slice(0, 600)
      : t.chat.ocrImageHint;
  }

  if (!combinedQuery) return;

  // Check PII on both user prompt and any extracted OCR text before rendering bubble
  const textToScan = attachment && attachment.extractedText
    ? `${combinedQuery}\n${attachment.extractedText}`
    : combinedQuery;

  const clientPiiPrecheck = detectSensitiveTaxOrNationalId(textToScan);

  const historySnapshot = state.chats[mode]
    .filter((item) => !item.isLoading && !item.rejected && !item.result?.isSmallTalk)
    .map((item) => ({
      rejected: item.rejected,
      displayUserText: item.displayUserText
    }));

  // Keep last 6 conversation messages (user + assistant turns) for multi-turn RAG memory
  const conversationHistory = state.chats[mode]
    .filter((item) => !item.isLoading && !item.rejected && item.result)
    .flatMap((item) => [
      { role: 'user', content: item.displayUserText },
      {
        role: 'assistant',
        content: item.result.answer || '',
        matchedLawId: item.result.matchedLawId || null,
        intent: item.result.intent || null
      }
    ])
    .slice(-6);

  const initialDisplayUserText = clientPiiPrecheck.blocked
    ? (state.lang === 'ar'
      ? '[تم حجب النص لاحتوائه على رقم قومي أو رقم تسجيل ضريبي]'
      : '[Input redacted: contained National ID or Tax Registration Number]')
    : combinedQuery;

  const pendingEntry = {
    query: clientPiiPrecheck.blocked ? '' : textToScan,
    displayUserText: initialDisplayUserText,
    historySnapshot,
    attachmentName: (!clientPiiPrecheck.blocked && attachment) ? attachment.name : null,
    rejected: clientPiiPrecheck.blocked,
    isLoading: true,
    result: null
  };

  state.chats[mode].push(pendingEntry);

  if (explicitText === null) {
    els['prompt-input'].value = '';
    autoResizeTextarea();
    clearAttachment();
  }

  renderActiveThread();

  let result = null;
  try {
    const response = await fetch('./api/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: textToScan,
        track: mode,
        lang: state.lang,
        chatHistory: historySnapshot,
        history: conversationHistory
      })
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    result = await response.json();
  } catch (err) {
    // Graceful client-side fallback if backend API is unreachable
    const localResult = answerQuery({
      query: textToScan,
      track: mode,
      lang: state.lang,
      data: state.data,
      chatHistory: historySnapshot
    });
    result = {
      ...localResult,
      llm: {
        provider: 'ollama',
        model: 'qwen2.5:1.5b',
        used: false,
        fallback: !localResult.rejected && localResult.matched,
        status: 'fallback_offline',
        reason: err?.message || 'API unavailable',
        statusLabelAr: 'تعذر الاتصال بالخادم — تم الرد بالبديل الاحتياطي المحلي من searchEngine',
        statusLabelEn: 'Server unreachable — served via client-side searchEngine fallback'
      }
    };
  }

  pendingEntry.isLoading = false;
  pendingEntry.rejected = Boolean(result.rejected);
  pendingEntry.result = result;
  if (result.rejected) {
    pendingEntry.query = '';
    pendingEntry.attachmentName = null;
    pendingEntry.displayUserText = state.lang === 'ar'
      ? '[تم حجب النص لاحتوائه على رقم قومي أو رقم تسجيل ضريبي]'
      : '[Input redacted: contained National ID or Tax Registration Number]';
  }

  if (result.rejected) {
    dispatchIntegrationEvent('eta-tax-assistant:pii-blocked', { track: mode, reason: result.piiReason });
  } else {
    dispatchIntegrationEvent('eta-tax-assistant:query', {
      track: mode,
      matched: result.matched,
      matchedLawId: result.matchedLawId,
      llmUsed: Boolean(result.llm?.used),
      llmModel: result.llm?.model || null
    });
  }

  recordQueryAnalytics(state.analytics, { track: mode, result });

  renderActiveThread();
  if (!els['dashboard-modal'].hidden) {
    renderDashboard();
  }
}

function populateCategoryFilter() {
  const t = getStrings();
  const select = els['dash-cat-filter'];
  const prev = state.dashboardFilters.category;
  select.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = t.dashboard.allCategories;
  select.appendChild(allOpt);

  for (const cat of (state.data?.categories || [])) {
    const opt = document.createElement('option');
    opt.value = cat.id;
    opt.textContent = state.lang === 'ar' ? cat.name_ar : cat.name_en;
    select.appendChild(opt);
  }
  select.value = prev;
}

function getCategoryName(catId) {
  const cat = (state.data?.categories || []).find((c) => c.id === catId);
  if (!cat) return catId;
  return state.lang === 'ar' ? cat.name_ar : cat.name_en;
}

function renderDashboard() {
  if (!state.data || !state.analytics) return;
  const t = getStrings();
  const isAr = state.lang === 'ar';

  const extTotal = state.analytics.trackCounts.external;
  const intTotal = state.analytics.trackCounts.internal;
  els['kpi-total-value'].textContent = (extTotal + intTotal).toLocaleString(isAr ? 'ar-EG' : 'en-US');
  els['kpi-ext-value'].textContent = extTotal.toLocaleString(isAr ? 'ar-EG' : 'en-US');
  els['kpi-int-value'].textContent = intTotal.toLocaleString(isAr ? 'ar-EG' : 'en-US');
  els['kpi-pii-value'].textContent = state.analytics.blockedPiiCount.toLocaleString(isAr ? 'ar-EG' : 'en-US');

  const topList = getTopFaqs(state.data, state.analytics, {
    trackFilter: state.dashboardFilters.track,
    categoryFilter: state.dashboardFilters.category,
    search: state.dashboardFilters.search
  });

  const faqContainer = els['top-faq-list'];
  faqContainer.innerHTML = '';

  if (topList.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'modal-subheading';
    empty.textContent = t.dashboard.noResults;
    faqContainer.appendChild(empty);
  } else {
    const maxCount = Math.max(1, topList[0].totalCount);
    topList.forEach((item, idx) => {
      const { law, totalCount } = item;
      const qText = isAr ? law.question_ar : law.question_en;
      const refText = isAr ? law.reference_ar : law.reference_en;
      const pct = Math.round((totalCount / maxCount) * 100);

      const card = document.createElement('div');
      card.className = 'faq-rank-item';

      const topRow = document.createElement('div');
      topRow.className = 'faq-rank-top';
      const numBadge = document.createElement('span');
      numBadge.className = 'faq-rank-num';
      numBadge.textContent = String(idx + 1);
      const qSpan = document.createElement('span');
      qSpan.className = 'faq-rank-q';
      qSpan.textContent = qText;
      const countSpan = document.createElement('span');
      countSpan.className = 'faq-rank-count';
      countSpan.textContent = `${totalCount.toLocaleString(isAr ? 'ar-EG' : 'en-US')} ${t.dashboard.queriesUnit}`;
      topRow.append(numBadge, qSpan, countSpan);

      const barTrack = document.createElement('div');
      barTrack.className = 'bar-track';
      const barFill = document.createElement('div');
      barFill.className = 'bar-fill';
      barFill.style.width = `${pct}%`;
      barTrack.appendChild(barFill);

      const metaRow = document.createElement('div');
      metaRow.className = 'faq-rank-meta';
      const leftMeta = document.createElement('div');
      const trackBadge = document.createElement('span');
      trackBadge.className = `badge-track badge-${law.track}`;
      trackBadge.textContent = law.track === 'both'
        ? t.dashboard.trackBoth
        : law.track === 'external'
          ? t.dashboard.trackExternal
          : t.dashboard.trackInternal;
      const catText = document.createElement('span');
      catText.textContent = ` · ${getCategoryName(law.category)} · ${refText}`;
      leftMeta.append(trackBadge, catText);

      const jumpGroup = document.createElement('div');
      jumpGroup.className = 'faq-jump-actions';

      if (law.track === 'external' || law.track === 'both') {
        const btnExt = document.createElement('button');
        btnExt.type = 'button';
        btnExt.className = 'btn-mini';
        btnExt.textContent = t.dashboard.testInExternal;
        btnExt.addEventListener('click', () => {
          closeDashboardView();
          switchMode('external');
          sendQuery(qText);
        });
        jumpGroup.appendChild(btnExt);
      }

      if (law.track === 'internal' || law.track === 'both') {
        const btnInt = document.createElement('button');
        btnInt.type = 'button';
        btnInt.className = 'btn-mini';
        btnInt.textContent = t.dashboard.testInInternal;
        btnInt.addEventListener('click', () => {
          closeDashboardView();
          switchMode('internal');
          sendQuery(qText);
        });
        jumpGroup.appendChild(btnInt);
      }

      metaRow.append(leftMeta, jumpGroup);
      card.append(topRow, barTrack, metaRow);
      faqContainer.appendChild(card);
    });
  }

  // Category Breakdown
  const catContainer = els['category-breakdown-list'];
  catContainer.innerHTML = '';
  const catTotals = (state.data.categories || []).map((cat) => {
    const sum = (state.data.laws || [])
      .filter((l) => l.category === cat.id)
      .reduce((acc, l) => {
        const c = state.analytics.countsByLawId[l.id] || { external: 0, internal: 0 };
        return acc + c.external + c.internal;
      }, 0);
    return { cat, sum };
  }).sort((a, b) => b.sum - a.sum);

  const maxCat = Math.max(1, ...catTotals.map((x) => x.sum));
  for (const { cat, sum } of catTotals) {
    const row = document.createElement('div');
    const top = document.createElement('div');
    top.className = 'cat-row-top';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = isAr ? cat.name_ar : cat.name_en;
    const valSpan = document.createElement('span');
    valSpan.textContent = sum.toLocaleString(isAr ? 'ar-EG' : 'en-US');
    top.append(nameSpan, valSpan);

    const trackBar = document.createElement('div');
    trackBar.className = 'bar-track';
    const fillBar = document.createElement('div');
    fillBar.className = 'bar-fill';
    fillBar.style.width = `${Math.round((sum / maxCat) * 100)}%`;
    trackBar.appendChild(fillBar);

    row.append(top, trackBar);
    catContainer.appendChild(row);
  }
}

function openDashboardView() {
  renderDashboard();
  els['dashboard-modal'].hidden = false;
  els['chat-workspace']?.classList.add('is-dashboard-open');
  els['open-dashboard-btn']?.classList.add('active');
  els['active-mode-text'].textContent = getStrings().dashboard.title;
  if (els['close-dashboard-btn']) {
    els['close-dashboard-btn'].textContent = state.lang === 'ar' ? '← العودة للمحادثة' : '← Back to Chat';
  }
  if (window.innerWidth <= 860) {
    state.sidebarCollapsed = true;
    syncSidebarResponsive();
  }
}

function closeDashboardView() {
  const isOpen = !els['dashboard-modal'].hidden || els['chat-workspace']?.classList.contains('is-dashboard-open');
  if (!isOpen) return;
  els['dashboard-modal'].hidden = true;
  els['chat-workspace']?.classList.remove('is-dashboard-open');
  els['open-dashboard-btn']?.classList.remove('active');
  applyTranslations();
}

function switchMode(newMode) {
  state.activeMode = newMode;
  closeDashboardView();
  applyTranslations();
  renderActiveThread();
  if (window.innerWidth <= 860) {
    state.sidebarCollapsed = true;
    syncSidebarResponsive();
  }
}

function loadExternalScriptOnce(src) {
  window.__loadedScripts = window.__loadedScripts || {};
  if (window.__loadedScripts[src]) return window.__loadedScripts[src];
  window.__loadedScripts[src] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
  return window.__loadedScripts[src];
}

async function runTesseractOcr(imageSource) {
  await loadExternalScriptOnce('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js');
  if (!window.Tesseract) throw new Error('Tesseract unavailable');
  const res = await window.Tesseract.recognize(imageSource, 'ara+eng');
  return String(res?.data?.text || '').trim();
}

async function extractPdfTextOrOcr(file) {
  await loadExternalScriptOnce('https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js');
  const pdfjsLib = window.pdfjsLib;
  if (!pdfjsLib) throw new Error('PDF.js unavailable');
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  let textParts = [];
  const maxTextPages = Math.min(pdf.numPages, 8);
  for (let p = 1; p <= maxTextPages; p += 1) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const pageStr = tc.items.map((it) => it.str || '').join(' ').trim();
    if (pageStr) textParts.push(pageStr);
  }
  const directText = textParts.join('\n').trim();
  if (directText.length >= 25) {
    return directText;
  }

  // Scanned PDF fallback: render first 2 pages to canvas & run Tesseract (ara+eng)
  const ocrParts = [];
  const maxOcrPages = Math.min(pdf.numPages, 2);
  for (let p = 1; p <= maxOcrPages; p += 1) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1.8 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    const pageOcr = await runTesseractOcr(canvas);
    if (pageOcr) ocrParts.push(pageOcr);
  }
  return ocrParts.join('\n').trim();
}

function applyExtractedSanitizedText({ fileName, rawText, isImageOrPdf }) {
  const t = getStrings();
  const isAr = state.lang === 'ar';
  const { redactedText, hadPii } = redactSensitiveTaxOrNationalId(rawText, state.lang);
  const cleanText = redactedText.trim();

  state.pendingAttachment = {
    name: fileName,
    extractedText: cleanText,
    isImageOrPdf
  };
  els['attachment-name'].textContent = hadPii
    ? `${t.chat.ocrAttachedPrefix} ${fileName} (${isAr ? 'تم طمس البيانات الحساسة' : 'PII redacted'})`
    : `${t.chat.ocrAttachedPrefix} ${fileName}`;
  els['attachment-bar'].hidden = false;

  // Show the cleaned extracted text directly in the prompt box so the user sees it is safe
  if (cleanText) {
    const existing = els['prompt-input'].value.trim();
    els['prompt-input'].value = existing ? `${existing}\n${cleanText.slice(0, 1200)}` : cleanText.slice(0, 1200);
    autoResizeTextarea();
  }
  if (hadPii) {
    showToast(isAr
      ? 'تم طمس وحجب الرقم القومي / الضريبي تلقائياً من النص المستخرج لحماية خصوصيتك.'
      : 'Sensitive National/Tax IDs were automatically redacted from the extracted text.');
  }
  updateSendButtonVisibility();
}

async function handleOcrFileSelection(file) {
  if (!file) return;
  const t = getStrings();
  const isAr = state.lang === 'ar';

  // Check filename itself for sensitive IDs
  const nameCheck = detectSensitiveTaxOrNationalId(file.name);
  if (nameCheck.blocked) {
    recordQueryAnalytics(state.analytics, { track: state.activeMode, result: { rejected: true } });
    showToast(t.chat.ocrPiiRejected);
    clearAttachment();
    return;
  }

  const isTextLike = /\.(txt|csv|json|md|log)$/i.test(file.name) || file.type.startsWith('text/');
  const isAudio = /\.(mp3|wav|m4a|ogg|webm)$/i.test(file.name) || file.type.startsWith('audio/');
  const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  const isImage = /\.(png|jpe?g|webp|bmp|gif)$/i.test(file.name) || file.type.startsWith('image/');

  if (isTextLike) {
    const reader = new FileReader();
    reader.onload = () => {
      applyExtractedSanitizedText({
        fileName: file.name,
        rawText: String(reader.result || ''),
        isImageOrPdf: false
      });
    };
    reader.readAsText(file);
    return;
  }

  if (isAudio) {
    showToast(isAr ? 'جارٍ تحويل الملف الصوتي إلى نص...' : 'Transcribing audio file...');
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
      const base64Audio = btoa(bin);

      const res = await fetch('./api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type || 'audio/mpeg',
          base64Audio,
          lang: state.lang
        })
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      applyExtractedSanitizedText({
        fileName: file.name,
        rawText: json.text || '',
        isImageOrPdf: false
      });
    } catch (err) {
      showToast(err?.message || (isAr ? 'تعذر تحويل الملف الصوتي.' : 'Audio transcription failed.'));
      clearAttachment();
    }
    return;
  }

  if (isPdf) {
    showToast(isAr ? 'جارٍ استخراج النص من ملف PDF...' : 'Extracting text from PDF...');
    try {
      const pdfText = await extractPdfTextOrOcr(file);
      applyExtractedSanitizedText({
        fileName: file.name,
        rawText: pdfText,
        isImageOrPdf: true
      });
    } catch {
      state.pendingAttachment = { name: file.name, extractedText: '', isImageOrPdf: true };
      els['attachment-name'].textContent = `${t.chat.ocrAttachedPrefix} ${file.name}`;
      els['attachment-bar'].hidden = false;
      updateSendButtonVisibility();
    }
    return;
  }

  if (isImage) {
    showToast(isAr ? 'جارٍ استخراج النص من الصورة (OCR ara+eng)...' : 'Running OCR (ara+eng) on image...');
    try {
      const ocrText = await runTesseractOcr(file);
      applyExtractedSanitizedText({
        fileName: file.name,
        rawText: ocrText,
        isImageOrPdf: true
      });
    } catch {
      state.pendingAttachment = { name: file.name, extractedText: '', isImageOrPdf: true };
      els['attachment-name'].textContent = `${t.chat.ocrAttachedPrefix} ${file.name}`;
      els['attachment-bar'].hidden = false;
      updateSendButtonVisibility();
    }
    return;
  }

  state.pendingAttachment = { name: file.name, extractedText: '', isImageOrPdf: true };
  els['attachment-name'].textContent = `${t.chat.ocrAttachedPrefix} ${file.name}`;
  els['attachment-bar'].hidden = false;
  updateSendButtonVisibility();
}

function toggleVoiceRecording() {
  const t = getStrings();
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast(t.chat.voiceUnsupported);
    return;
  }

  if (state.isRecording && state.recognition) {
    state.recognition.stop();
    return;
  }

  const recognition = new SpeechRec();
  recognition.lang = state.lang === 'ar' ? 'ar-EG' : 'en-US';
  recognition.interimResults = true;
  recognition.continuous = false;

  const baseText = els['prompt-input'].value.trim();

  recognition.onstart = () => {
    state.isRecording = true;
    state.recognition = recognition;
    els['voice-btn'].classList.add('recording');
    els['voice-btn'].title = t.chat.voiceListening;
    els['voice-status-dot'].hidden = false;
    updateSendButtonVisibility();
  };

  recognition.onresult = (event) => {
    let transcript = '';
    for (let i = 0; i < event.results.length; i += 1) {
      transcript += event.results[i][0].transcript;
    }
    const combined = baseText ? `${baseText} ${transcript}` : transcript;
    const { redactedText, hadPii } = redactSensitiveTaxOrNationalId(combined, state.lang);
    els['prompt-input'].value = redactedText;
    if (hadPii) {
      showToast(state.lang === 'ar'
        ? 'تم حجب الرقم القومي / الضريبي تلقائياً من التسجيل الصوتي.'
        : 'Sensitive IDs were automatically redacted from voice input.');
    }
    autoResizeTextarea();
    updateSendButtonVisibility();
  };

  recognition.onerror = () => {
    state.isRecording = false;
    els['voice-btn'].classList.remove('recording');
    els['voice-status-dot'].hidden = true;
    updateSendButtonVisibility();
  };

  recognition.onend = () => {
    state.isRecording = false;
    state.recognition = null;
    els['voice-btn'].classList.remove('recording');
    els['voice-btn'].title = getStrings().chat.voiceTooltip;
    els['voice-status-dot'].hidden = true;
    updateSendButtonVisibility();
  };

  recognition.start();
}

function getNewLawTemplateJson() {
  return JSON.stringify(
    {
      id: 'law-custom-2026',
      track: 'both',
      category: 'facilitation_2025',
      featured_welcome: true,
      base_frequency: 1,
      question_ar: 'نص السؤال الضريبي بالعربية؟',
      question_en: 'Tax question text in English?',
      keywords_ar: ['كلمة مفتاحية 1', 'كلمة مفتاحية 2'],
      keywords_en: ['keyword 1', 'keyword 2'],
      answer_ar: 'الإجابة الاسترشادية الكاملة بالعربية...',
      answer_en: 'Complete advisory answer in English...',
      internal_notes_ar: 'توجيه داخلي اختياري لموظف خدمة المستثمرين',
      internal_notes_en: 'Optional internal guidance for staff',
      reference_ar: 'القانون رقم (...) لسنة 2026',
      reference_en: 'Law No. (...) of 2026',
      effective_date: '2026-01-01',
      deadline_alert_ar: 'تنبيه مهلة اختياري إذا كان للقانون موعد نهائي',
      deadline_alert_en: 'Optional deadline expiry alert if applicable',
      related_questions_ar: ['سؤال مقترح 1؟', 'سؤال مقترح 2؟', 'سؤال مقترح 3؟'],
      related_questions_en: ['Suggested question 1?', 'Suggested question 2?', 'Suggested question 3?']
    },
    null,
    2
  );
}

function bindEvents() {
  // Sidebar collapse/expand (toggles between Gemini slim icon rail & expanded drawer)
  els['sidebar-collapse-btn'].addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    syncSidebarResponsive();
  });

  if (els['pill-mode-ext'] && els['pill-mode-int']) {
    els['pill-mode-ext'].addEventListener('click', () => switchMode('external'));
    els['pill-mode-int'].addEventListener('click', () => switchMode('internal'));
  }

  els['sidebar-expand-btn'].addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    syncSidebarResponsive();
  });

  els['sidebar-backdrop'].addEventListener('click', () => {
    state.sidebarCollapsed = true;
    syncSidebarResponsive();
  });

  window.addEventListener('resize', syncSidebarResponsive);

  // + New Chat
  els['new-chat-btn'].addEventListener('click', () => {
    closeDashboardView();
    state.chats[state.activeMode] = [];
    clearAttachment();
    renderActiveThread();
    if (window.innerWidth <= 860) {
      state.sidebarCollapsed = true;
      syncSidebarResponsive();
    }
  });

  // Mode switcher
  els['mode-external-btn'].addEventListener('click', () => switchMode('external'));
  els['mode-internal-btn'].addEventListener('click', () => switchMode('internal'));

  // Smart Document Upload Modal (PDF / TXT -> auto metadata + chunking + hot reload)
  let selectedUploadFile = null;
  const resetUploadModal = () => {
    selectedUploadFile = null;
    if (els['upload-doc-input']) els['upload-doc-input'].value = '';
    if (els['upload-selected-file']) {
      els['upload-selected-file'].textContent = state.lang === 'ar' ? 'لم يتم اختيار ملف بعد' : 'No file selected yet';
    }
    if (els['upload-doc-submit-btn']) els['upload-doc-submit-btn'].disabled = true;
    if (els['upload-doc-loading']) els['upload-doc-loading'].hidden = true;
    if (els['upload-doc-error']) {
      els['upload-doc-error'].hidden = true;
      els['upload-doc-error'].textContent = '';
    }
    if (els['upload-doc-result']) {
      els['upload-doc-result'].hidden = true;
      els['upload-doc-result'].innerHTML = '';
    }
  };

  els['reload-json-btn'].addEventListener('click', () => {
    resetUploadModal();
    els['upload-doc-modal'].hidden = false;
    if (window.innerWidth <= 860) {
      state.sidebarCollapsed = true;
      syncSidebarResponsive();
    }
  });

  const closeUploadModal = () => {
    els['upload-doc-modal'].hidden = true;
  };
  els['close-upload-doc-btn']?.addEventListener('click', closeUploadModal);
  els['close-upload-doc-btn-2']?.addEventListener('click', closeUploadModal);
  els['upload-doc-modal']?.addEventListener('click', (e) => {
    if (e.target === els['upload-doc-modal']) closeUploadModal();
  });

  const setSelectedUploadFile = (file) => {
    if (!file) return;
    selectedUploadFile = file;
    els['upload-selected-file'].textContent = file.name;
    els['upload-doc-submit-btn'].disabled = false;
    els['upload-doc-error'].hidden = true;
    els['upload-doc-result'].hidden = true;
  };

  els['upload-doc-input']?.addEventListener('change', (e) => {
    setSelectedUploadFile(e.target.files?.[0]);
  });

  els['upload-dropzone']?.addEventListener('dragover', (e) => {
    e.preventDefault();
    els['upload-dropzone'].classList.add('dragover');
  });
  els['upload-dropzone']?.addEventListener('dragleave', () => {
    els['upload-dropzone'].classList.remove('dragover');
  });
  els['upload-dropzone']?.addEventListener('drop', (e) => {
    e.preventDefault();
    els['upload-dropzone'].classList.remove('dragover');
    setSelectedUploadFile(e.dataTransfer?.files?.[0]);
  });

  els['upload-doc-submit-btn']?.addEventListener('click', async () => {
    if (!selectedUploadFile) return;
    const isAr = state.lang === 'ar';
    els['upload-doc-submit-btn'].disabled = true;
    els['upload-doc-loading'].hidden = false;
    els['upload-doc-error'].hidden = true;
    els['upload-doc-result'].hidden = true;

    try {
      const formData = new FormData();
      formData.append('file', selectedUploadFile);
      const res = await fetch('./api/laws/upload-document', {
        method: 'POST',
        body: formData
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }

      // Hot-reload laws in UI and update sidebar counter immediately
      state.data = await fetchTaxLaws();
      state.analytics = loadAnalytics(state.data);
      applyTranslations();
      populateCategoryFilter();
      if (!els['dashboard-modal'].hidden) renderDashboard();

      const meta = json.extractedMetadata || {};
      const dlText = meta.deadline_date
        ? meta.deadline_date
        : (isAr ? 'دائم (بدون مهلة انتهاء)' : 'Permanent (no expiry)');

      els['upload-doc-result'].innerHTML = '';
      const heading = document.createElement('strong');
      heading.textContent = isAr
        ? '✅ تم تحليل القرار وتفعيله في ذاكرة المساعد فوراً!'
        : '✅ Document analyzed & activated immediately!';

      const rows = [
        [isAr ? 'اسم القرار المستخرج:' : 'Extracted Title:', meta.title || '-'],
        [isAr ? 'تاريخ السريان:' : 'Effective Date:', meta.effective_date || '-'],
        [isAr ? 'تاريخ انتهاء المهلة:' : 'Deadline Date:', dlText],
        [isAr ? 'عدد الفقرات المفهرسة:' : 'Indexed Chunks:', String(json.chunksAdded || 0)],
        [isAr ? 'إجمالي القوانين الآن:' : 'Total Laws Now:', String(json.totalLaws || 0)]
      ];
      els['upload-doc-result'].appendChild(heading);
      for (const [k, v] of rows) {
        const line = document.createElement('div');
        line.className = 'upload-result-row';
        const lbl = document.createElement('span');
        lbl.textContent = k;
        const val = document.createElement('strong');
        val.textContent = v;
        line.append(lbl, val);
        els['upload-doc-result'].appendChild(line);
      }
      els['upload-doc-result'].hidden = false;
      showToast(getStrings().sidebar.reloadedToast);
    } catch (err) {
      els['upload-doc-error'].textContent = err?.message || (isAr ? 'تعذر رفع الملف.' : 'Upload failed.');
      els['upload-doc-error'].hidden = false;
      els['upload-doc-submit-btn'].disabled = false;
    } finally {
      els['upload-doc-loading'].hidden = true;
    }
  });

  // Language switcher
  els['lang-toggle-btn'].addEventListener('click', () => {
    state.lang = state.lang === 'ar' ? 'en' : 'ar';
    applyTranslations();
    populateCategoryFilter();
    renderActiveThread();
    if (!els['dashboard-modal'].hidden) renderDashboard();
  });

  // Auto-expanding prompt textarea & Enter-to-send
  els['prompt-input'].addEventListener('input', () => {
    autoResizeTextarea();
    updateSendButtonVisibility();
  });
  els['prompt-input'].addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendQuery();
    }
  });

  els['prompt-form'].addEventListener('submit', (e) => {
    e.preventDefault();
    sendQuery();
  });

  // OCR Attachment & Voice Recording
  els['attach-ocr-btn'].addEventListener('click', () => els['ocr-file-input'].click());
  els['ocr-file-input'].addEventListener('change', (e) => {
    handleOcrFileSelection(e.target.files?.[0]);
  });
  els['remove-attachment-btn'].addEventListener('click', clearAttachment);
  els['voice-btn'].addEventListener('click', toggleVoiceRecording);

  // Full-Workspace Dashboard Page (non-popup)
  els['open-dashboard-btn'].addEventListener('click', openDashboardView);
  els['close-dashboard-btn']?.addEventListener('click', closeDashboardView);

  els['dash-track-filter'].addEventListener('change', (e) => {
    state.dashboardFilters.track = e.target.value;
    renderDashboard();
  });
  els['dash-cat-filter'].addEventListener('change', (e) => {
    state.dashboardFilters.category = e.target.value;
    renderDashboard();
  });
  els['dash-search-input'].addEventListener('input', (e) => {
    state.dashboardFilters.search = e.target.value;
    renderDashboard();
  });
  els['reset-stats-btn']?.addEventListener('click', () => {
    if (!state.data) return;
    state.analytics = resetAnalytics(state.data);
    renderDashboard();
  });

  // JSON Template Modal
  els['open-json-modal-btn']?.addEventListener('click', () => {
    els['json-template-preview'].textContent = getNewLawTemplateJson();
    els['json-modal'].hidden = false;
  });

  const closeJson = () => {
    els['json-modal'].hidden = true;
  };
  els['close-json-modal-btn'].addEventListener('click', closeJson);
  els['close-json-modal-btn-2'].addEventListener('click', closeJson);
  els['json-modal'].addEventListener('click', (e) => {
    if (e.target === els['json-modal']) closeJson();
  });

  els['copy-json-template-btn'].addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(getNewLawTemplateJson());
      els['copy-json-template-btn'].textContent = getStrings().dashboard.copied;
      setTimeout(() => {
        els['copy-json-template-btn'].textContent = getStrings().dashboard.copyTemplate;
      }, 1500);
    } catch {
      // Ignore clipboard error
    }
  });

  // Law 6/2025 Advisory Tax Estimator Modal
  els['open-estimator-btn'].addEventListener('click', () => {
    renderEstimatorModal();
    els['estimator-modal'].hidden = false;
    if (window.innerWidth <= 860) {
      state.sidebarCollapsed = true;
      syncSidebarResponsive();
    }
  });

  const closeEst = () => {
    els['estimator-modal'].hidden = true;
  };
  els['close-estimator-btn'].addEventListener('click', closeEst);
  els['close-estimator-btn-2'].addEventListener('click', closeEst);
  els['estimator-modal'].addEventListener('click', (e) => {
    if (e.target === els['estimator-modal']) closeEst();
  });

  els['est-turnover-input'].addEventListener('input', renderEstimatorModal);

  els['est-ask-chat-btn'].addEventListener('click', () => {
    const val = Number(els['est-turnover-input'].value);
    if (!Number.isFinite(val) || val <= 0) return;
    closeEst();
    const q = state.lang === 'ar'
      ? `حجم أعمالي السنوي ${val} جنيه، ما التقدير الاسترشادي للضريبة وفق القانون 6 لسنة 2025؟`
      : `My annual turnover is ${val} EGP, what is the advisory tax estimate under Law 6 of 2025?`;
    sendQuery(q);
  });
}

function renderEstimatorModal() {
  const t = getStrings();
  const isAr = state.lang === 'ar';
  const fmt = (n) => Number(n).toLocaleString(isAr ? 'ar-EG' : 'en-US');

  // Presets
  const presetsEl = els['est-presets'];
  presetsEl.innerHTML = '';
  for (const preset of t.estimator.presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-mini';
    btn.textContent = preset.label;
    btn.addEventListener('click', () => {
      els['est-turnover-input'].value = String(preset.value);
      renderEstimatorModal();
    });
    presetsEl.appendChild(btn);
  }

  const box = els['est-result-box'];
  box.innerHTML = '';
  const turnover = Number(els['est-turnover-input'].value);
  const est = estimateLaw6Tax(turnover, state.lang);

  if (!est.valid) return;

  if (!est.eligible) {
    const warn = document.createElement('div');
    warn.className = 'bot-rejected-box';
    warn.textContent = est.message;
    box.appendChild(warn);
  } else {
    const strip = document.createElement('div');
    strip.className = 'tax-est-strip';
    const cells = [
      [t.chat.estTurnoverLabel, `${fmt(est.turnover)} ${t.chat.estCurrency}`],
      [t.chat.estRateLabel, est.rateLabel],
      [t.chat.estTaxLabel, `${fmt(est.estimatedTax)} ${t.chat.estCurrency}`]
    ];
    for (const [lbl, val] of cells) {
      const cell = document.createElement('div');
      cell.className = 'tax-est-cell';
      const sp = document.createElement('span');
      sp.textContent = lbl;
      const st = document.createElement('strong');
      st.textContent = val;
      cell.append(sp, st);
      strip.appendChild(cell);
    }
    box.appendChild(strip);
  }

  const disc = document.createElement('div');
  disc.className = 'bot-disclaimer';
  disc.textContent = est.notice;
  box.appendChild(disc);
}

async function init() {
  cacheElements();
  if (window.innerWidth <= 860) {
    state.sidebarCollapsed = true;
  }
  syncSidebarResponsive();
  bindEvents();
  applyTranslations();
  updateSendButtonVisibility();

  try {
    state.data = await fetchTaxLaws();
    state.analytics = loadAnalytics(state.data);
  } catch (err) {
    console.error('Error loading local JSON backend/data/tax_laws.json:', err);
    state.data = { meta: {}, categories: [], laws: [] };
    state.analytics = loadAnalytics(state.data);
  }

  applyTranslations();
  populateCategoryFilter();
  renderActiveThread();

  registerPortalIntegration({
    ask: (text, mode) => {
      if (mode && (mode === 'external' || mode === 'internal')) {
        switchMode(mode);
      }
      sendQuery(String(text || ''));
    },
    switchMode: (mode) => {
      if (mode === 'external' || mode === 'internal') {
        switchMode(mode);
      }
    },
    getStateSnapshot: () => ({
      lang: state.lang,
      activeMode: state.activeMode,
      rulesCount: (state.data?.laws || []).length,
      chatsCount: {
        external: state.chats.external.length,
        internal: state.chats.internal.length
      }
    })
  });
}

init();
