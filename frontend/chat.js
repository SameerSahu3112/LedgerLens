// Ask LedgerLens — read-only chat helper.
// The panel is purely additive: it never changes the audit flow.

const MAX_HISTORY = 10;

const chatState = {
  history: [],
  busy: false,
  typingRow: null,
};

const chatEls = {};

function formatINR(value) {
  return '₹' + Math.round(Number(value) || 0).toLocaleString('en-IN');
}

function formatWhen(value) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value || '');
  return parsed.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function scrollMessages() {
  chatEls.messages.scrollTop = chatEls.messages.scrollHeight;
}

function appendMessage(role, text, options = {}) {
  const row = el('div', `chat-row ${role}`);
  const bubble = el('div', `chat-bubble ${role}${options.error ? ' error' : ''}`, text);
  row.appendChild(bubble);

  const tools = options.tools || [];
  if (tools.length) {
    const chips = el('div', 'chat-tool-chips');
    tools.forEach((tool) => {
      chips.appendChild(el('span', 'chat-tool-chip', String(tool).replace(/_/g, ' ')));
    });
    row.appendChild(chips);
  }

  const evidence = options.evidence || [];
  if (evidence.length) {
    const details = document.createElement('details');
    details.className = 'chat-evidence';
    const summary = document.createElement('summary');
    summary.textContent = `Evidence (${evidence.length} ${evidence.length === 1 ? 'row' : 'rows'})`;
    details.appendChild(summary);
    // textContent keeps ledger/vendor/CSV fields inert.
    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(evidence, null, 2);
    details.appendChild(pre);
    row.appendChild(details);
  }

  chatEls.messages.appendChild(row);
  scrollMessages();
  return row;
}

function setTyping(active) {
  if (active && !chatState.typingRow) {
    const row = el('div', 'chat-row assistant');
    const dots = el('div', 'chat-typing');
    dots.setAttribute('aria-label', 'LedgerLens is thinking');
    dots.appendChild(el('span'));
    dots.appendChild(el('span'));
    dots.appendChild(el('span'));
    row.appendChild(dots);
    chatEls.messages.appendChild(row);
    chatState.typingRow = row;
    scrollMessages();
  } else if (!active && chatState.typingRow) {
    chatState.typingRow.remove();
    chatState.typingRow = null;
  }
}

function openChat() {
  chatEls.panel.hidden = false;
  chatEls.launcher.setAttribute('aria-expanded', 'true');
  window.setTimeout(() => chatEls.input.focus(), 30);
}

function closeChat() {
  chatEls.panel.hidden = true;
  chatEls.launcher.setAttribute('aria-expanded', 'false');
  chatEls.launcher.focus();
}

function openWithQuestion(question) {
  openChat();
  chatEls.input.value = question;
  chatEls.input.focus();
  chatEls.input.setSelectionRange(question.length, question.length);
}

async function sendMessage(prefilled) {
  const message = (prefilled !== undefined ? prefilled : chatEls.input.value).trim();
  if (!message || chatState.busy) return;

  chatState.busy = true;
  chatEls.send.disabled = true;
  chatEls.input.value = '';
  appendMessage('user', message);
  setTyping(true);

  try {
    const response = await fetch(`${String(window.API_BASE_URL || '').replace(/\/+$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        history: chatState.history.slice(-MAX_HISTORY),
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    const answer = typeof data.answer === 'string' && data.answer.trim()
      ? data.answer
      : 'I could not build an answer from the stored data.';

    appendMessage('assistant', answer, {
      tools: Array.isArray(data.tools_used) ? data.tools_used : [],
      evidence: Array.isArray(data.evidence) ? data.evidence : [],
    });

    chatState.history.push({ role: 'user', content: message });
    chatState.history.push({ role: 'assistant', content: answer });
    chatState.history = chatState.history.slice(-MAX_HISTORY);

    if ((data.tools_used || []).includes('propose_payment')) {
      refreshProposals();
    }
  } catch {
    appendMessage(
      'assistant',
      'I could not reach the audit engine. Start the Python server (python app.py) and try again.',
      { error: true }
    );
  } finally {
    setTyping(false);
    chatState.busy = false;
    chatEls.send.disabled = false;
    chatEls.input.focus();
  }
}

async function refreshProposals() {
  const list = document.getElementById('chat-proposals-list');
  const count = document.getElementById('chat-proposals-count');
  if (!list || !count) return;

  try {
    const response = await fetch(`${String(window.API_BASE_URL || '').replace(/\/+$/, '')}/api/proposals`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const proposals = Array.isArray(data.proposals) ? data.proposals : [];

    count.textContent = `${proposals.length} waiting`;
    list.replaceChildren();

    if (!proposals.length) {
      list.appendChild(el('p', 'font-body text-body-sm text-on-surface-variant', 'No proposals from chat yet.'));
      return;
    }

    proposals.forEach((proposal) => {
      const row = el(
        'div',
        'flex flex-wrap items-center justify-between gap-3 rounded-md border border-outline-variant bg-surface-container-low px-4 py-3'
      );

      const left = document.createElement('div');
      left.className = 'min-w-0';
      left.appendChild(el(
        'p',
        'font-title text-title-sm text-on-surface',
        `${proposal.invoice_id} · ${proposal.vendor}`
      ));
      left.appendChild(el(
        'p',
        'font-body text-body-sm text-on-surface-variant',
        `Proposal ${proposal.proposal_id} · ${formatWhen(proposal.created_at)}`
      ));

      const right = document.createElement('div');
      right.className = 'flex items-center gap-3 shrink-0';
      right.appendChild(el(
        'span',
        'font-title text-title-sm text-on-surface tabular-nums',
        formatINR(proposal.amount)
      ));
      const chip = el(
        'span',
        'inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-policy-container text-on-policy-container font-label text-label-md',
        'Waiting for approval'
      );
      const icon = el('span', 'material-symbols-outlined text-[13px]', 'pending_actions');
      icon.setAttribute('aria-hidden', 'true');
      chip.prepend(icon);
      right.appendChild(chip);

      row.appendChild(left);
      row.appendChild(right);
      list.appendChild(row);
    });
  } catch {
    // Leave the existing empty state in place when the backend is offline.
  }
}

function wireChat() {
  chatEls.panel = document.getElementById('chat-panel');
  chatEls.launcher = document.getElementById('chat-launcher');
  chatEls.close = document.getElementById('chat-close');
  chatEls.messages = document.getElementById('chat-messages');
  chatEls.form = document.getElementById('chat-form');
  chatEls.input = document.getElementById('chat-input');
  chatEls.send = document.getElementById('chat-send');
  if (!chatEls.panel || !chatEls.launcher) return;

  chatEls.launcher.addEventListener('click', () => {
    if (chatEls.panel.hidden) openChat();
    else closeChat();
  });
  chatEls.close.addEventListener('click', closeChat);

  chatEls.form.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });

  chatEls.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });

  document.getElementById('chat-suggestions').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-chat-suggestion]');
    if (!chip) return;
    openChat();
    sendMessage(chip.getAttribute('data-chat-suggestion'));
  });

  // "Ask why" lives inside a clickable table row. Capture phase stops the
  // row toggle without changing the approval table's existing behavior.
  document.addEventListener('click', (event) => {
    const ask = event.target.closest('[data-ask-why]');
    if (!ask) return;
    event.preventDefault();
    event.stopPropagation();
    openWithQuestion(`Why was ${ask.getAttribute('data-ask-why')} flagged?`);
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !chatEls.panel.hidden) closeChat();
  });

  window.addEventListener('ledgerlens:view-change', (event) => {
    if (event.detail && (event.detail.view === 'approve' || event.detail.view === 'approval')) refreshProposals();
  });

  refreshProposals();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', wireChat);
} else {
  wireChat();
}
