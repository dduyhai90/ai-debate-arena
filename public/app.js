// ─── AI Debate Arena - Frontend App ──────────────────────────────────

// Configure marked.js
if (typeof marked !== 'undefined') {
  marked.setOptions({
    breaks: true,
    gfm: true,
  });
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ─── State ───────────────────────────────────────────────────────────
let currentSessionId = null;
let currentSession = null;
let lastMessageId = 0;
let pollTimer = null;
let realtimeSocket = null;
let realtimeReconnectTimer = null;
let currentFilter = 'all';
let pendingAttachments = [];

// ─── API Helpers ─────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return res.json();
}

// ─── Session List ────────────────────────────────────────────────────
async function loadSessions() {
  const sessions = await api(`/sessions?status=${currentFilter}`);
  const list = $('#session-list');

  if (!sessions.length) {
    list.innerHTML = '<div class="empty-state">No sessions yet</div>';
    return;
  }

  list.innerHTML = sessions.map(s => {
    const isActive = s.id === currentSessionId;
    const timeAgo = formatTimeAgo(s.updated_at);
    return `
      <div class="session-item ${isActive ? 'active' : ''}" data-id="${s.id}">
        <div class="session-item-topic">${escapeHtml(s.topic)}</div>
        <div class="session-item-meta">
          <span class="status-dot ${s.status}"></span>
          ${escapeHtml(s.agent_a)} vs ${escapeHtml(s.agent_b)}
          · ${s.message_count} msgs
          · ${timeAgo}
        </div>
      </div>
    `;
  }).join('');

  list.querySelectorAll('.session-item').forEach(el => {
    el.addEventListener('click', () => selectSession(el.dataset.id));
  });
}

// ─── Select Session ──────────────────────────────────────────────────
async function selectSession(id) {
  currentSessionId = id;
  lastMessageId = 0;
  
  $('#welcome-screen').classList.add('hidden');
  $('#session-view').classList.remove('hidden');
  
  const session = await api(`/sessions/${id}`);
  currentSession = session;
  
  $('#session-topic').textContent = session.topic;
  $('#session-desc').textContent = session.description || '';
  $('#agent-a-name').textContent = session.agent_a;
  $('#agent-b-name').textContent = session.agent_b;
  $('#session-id-display').textContent = session.id;
  
  // Populate turn switcher dropdown with agent names
  const turnOptA = $('#turn-opt-a-name');
  const turnOptB = $('#turn-opt-b-name');
  if (turnOptA) turnOptA.textContent = session.agent_a;
  if (turnOptB) turnOptB.textContent = session.agent_b;
  
  updateStatusBadge(session);
  updateControls(session);
  
  // Load messages fresh
  const messages = await api(`/sessions/${id}/messages`);
  renderMessages(messages, false);
  
  loadSessions();
  startPolling();
}

// ─── Update Status Badge ─────────────────────────────────────────
function updateStatusBadge(session) {
  const badge = $('#badge-status');
  badge.className = `badge clickable badge-${session.status}`;
  badge.textContent = session.status.toUpperCase();
  
  const turnBadge = $('#badge-turn');
  if (session.status === 'paused' && session.current_turn === 'User') {
    turnBadge.textContent = 'TURN: USER ▾';
    turnBadge.className = 'badge badge-user-turn clickable';
    turnBadge.classList.remove('hidden');
  } else if (session.current_turn && (session.status === 'active' || session.status === 'paused')) {
    turnBadge.textContent = `TURN: ${session.current_turn} ▾`;
    turnBadge.className = 'badge badge-turn clickable';
    turnBadge.classList.remove('hidden');
  } else {
    turnBadge.classList.add('hidden');
  }
  
  // Highlight active turn option
  const dropdown = $('#turn-dropdown');
  if (dropdown) {
    dropdown.querySelectorAll('.turn-option').forEach(opt => opt.classList.remove('active'));
    if (session.current_turn === session.agent_a) {
      dropdown.querySelector('.turn-opt-a')?.classList.add('active');
    } else if (session.current_turn === session.agent_b) {
      dropdown.querySelector('.turn-opt-b')?.classList.add('active');
    } else if (session.current_turn === 'User') {
      dropdown.querySelector('.turn-opt-user')?.classList.add('active');
    }
  }
}

// ─── Update Stop/Resume Controls ─────────────────────────────────────
function updateControls(session) {
  const btnStop = $('#btn-stop');
  const btnResume = $('#btn-resume');
  const btnEnd = $('#btn-end-session');
  const approvalPanel = $('#end-approval-panel');
  
  // Show/hide end session approval panel
  if (session.end_requested_by) {
    if (approvalPanel) {
      approvalPanel.classList.remove('hidden');
      $('#end-requested-by').textContent = session.end_requested_by;
    }
  } else {
    if (approvalPanel) approvalPanel.classList.add('hidden');
  }
  
  if (session.status === 'active') {
    btnStop.classList.remove('hidden');
    btnResume.classList.add('hidden');
    if (btnEnd) btnEnd.classList.remove('hidden');
  } else if (session.status === 'paused') {
    btnStop.classList.add('hidden');
    btnResume.classList.remove('hidden');
    if (btnEnd) btnEnd.classList.remove('hidden');
  } else {
    btnStop.classList.add('hidden');
    btnResume.classList.add('hidden');
    if (btnEnd) btnEnd.classList.add('hidden');
  }
}

// ─── Render Messages ─────────────────────────────────────────────────
function renderMessages(messages, append = false) {
  const container = $('#messages-container');
  
  if (!append) {
    container.innerHTML = '';
  }
  
  if (!messages.length && !append) {
    container.innerHTML = '<div class="empty-state">Waiting for messages...</div>';
    return;
  }
  
  // Remove empty state if appending
  if (append) {
    const empty = container.querySelector('.empty-state');
    if (empty) empty.remove();
  }

  messages.forEach(msg => {
    // Skip messages already in the DOM (e.g. rendered by both the
    // send-message response and a realtime refresh)
    if (container.querySelector(`[data-msg-id="${msg.id}"]`)) {
      lastMessageId = Math.max(lastMessageId, msg.id);
      return;
    }

    const div = document.createElement('div');
    const agentClass = msg.is_from_user ? 'user-msg' : getAgentClass(msg.agent_name);
    div.className = `message ${agentClass}`;
    div.dataset.msgId = msg.id;
    
    const time = new Date(msg.created_at);
    const timeStr = time.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const dateStr = time.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
    
    const endTurnHtml = msg.is_end_turn
      ? '<span class="end-turn-marker">END TURN</span>'
      : '';
    
    const queuedHtml = msg.is_queued
      ? '<span class="end-turn-marker" style="background:rgba(227,179,65,0.15);color:#e3b341;">QUEUED</span>'
      : '';
    const attachmentsHtml = renderAttachments(msg.attachments || []);
    
    // Render markdown content
    let renderedContent;
    try {
      renderedContent = typeof marked !== 'undefined'
        ? marked.parse(msg.content)
        : simpleMarkdown(msg.content);
    } catch (e) {
      renderedContent = simpleMarkdown(msg.content);
    }
    
    div.innerHTML = `
      <div class="message-header">
        <div class="message-header-left">
          <span class="message-agent">${escapeHtml(msg.agent_name)}</span>
          ${endTurnHtml}
          ${queuedHtml}
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="message-time">${timeStr} · ${dateStr}</span>
          <div class="message-actions">
            <button class="btn-msg-action" onclick="deleteMessage('${msg.id}')" title="Delete message">🗑️</button>
          </div>
        </div>
      </div>
      <div class="message-content">${renderedContent}</div>
      ${attachmentsHtml}
    `;
    
    container.appendChild(div);
    lastMessageId = Math.max(lastMessageId, msg.id);
  });
  
  // Auto-scroll to bottom
  container.scrollTop = container.scrollHeight;
}

function renderAttachments(attachments) {
  if (!attachments.length) return '';
  const items = attachments.map(file => {
    const isImage = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mime_type);
    const name = escapeHtml(file.original_filename);
    const size = formatFileSize(Number(file.file_size || 0));
    if (isImage) {
      return `
        <a class="attachment attachment-image" href="${file.url}" target="_blank" rel="noopener">
          <img src="${file.url}" alt="${name}" loading="lazy" />
          <span>${name} · ${size}</span>
        </a>
      `;
    }
    return `
      <a class="attachment" href="${file.url}" target="_blank" rel="noopener">
        <span>📎</span>
        <span>${name} · ${size}</span>
      </a>
    `;
  }).join('');
  return `<div class="message-attachments">${items}</div>`;
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ─── Simple Markdown Fallback ────────────────────────────────────────
function simpleMarkdown(text) {
  return escapeHtml(text)
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/\n/g, '<br>');
}

// ─── Get Agent CSS Class ─────────────────────────────────────────────
function getAgentClass(name) {
  if (!currentSession) return '';
  if (name === currentSession.agent_a) return 'agent-a';
  if (name === currentSession.agent_b) return 'agent-b';
  if (name === 'SYSTEM') return 'system';
  return 'user-msg';
}

// ─── Realtime + Polling ──────────────────────────────────────────────
let refreshInFlight = false;
let refreshQueued = false;

async function refreshCurrentSession() {
  if (!currentSessionId) return;

  // Prevent concurrent refreshes (WS event + poll timer) from fetching
  // the same messages with a stale lastMessageId and rendering duplicates
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;

  try {
    const session = await api(`/sessions/${currentSessionId}`);
    if (!session || session.error) return;
    currentSession = session;
    updateStatusBadge(session);
    updateControls(session);

    const messages = await api(`/sessions/${currentSessionId}/messages?after=${lastMessageId}`);
    if (messages.length > 0) {
      renderMessages(messages, true);
    }

    loadSessions();
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      refreshCurrentSession();
    }
  }
}

function startRealtime() {
  if (realtimeSocket) return;

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  realtimeSocket = new WebSocket(`${protocol}//${window.location.host}/ws`);

  realtimeSocket.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === 'connected') return;
      if (!currentSessionId || payload.session_id === currentSessionId) {
        refreshCurrentSession();
      } else {
        loadSessions();
      }
    } catch (err) {
      console.warn('Invalid realtime payload:', err);
    }
  };

  realtimeSocket.onclose = () => {
    realtimeSocket = null;
    if (realtimeReconnectTimer) clearTimeout(realtimeReconnectTimer);
    realtimeReconnectTimer = setTimeout(startRealtime, 3000);
  };

  realtimeSocket.onerror = () => {
    realtimeSocket?.close();
  };
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    refreshCurrentSession();
  }, 3000);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// ─── Actions: Stop/Resume Session ────────────────────────────────────
async function stopSession() {
  if (!currentSessionId) return;
  // Backend auto-saves current_turn into paused_turn
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body: { status: 'paused', current_turn: 'User' },
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

async function resumeSession() {
  if (!currentSessionId || !currentSession) return;
  // Backend auto-restores paused_turn as current_turn
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body: { status: 'active' },
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

// ─── Actions: Approve/Reject End Session ─────────────────────────────
async function approveEndSession() {
  if (!currentSessionId) return;
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body: { status: 'completed', end_requested_by: null },
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

async function rejectEndSession() {
  if (!currentSessionId) return;
  const reason = $('#end-reject-reason')?.value?.trim() || '';
  
  // Clear end request and resume session
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body: { status: 'active', end_requested_by: null },
  });
  
  // Post rejection message if reason provided
  if (reason) {
    await api(`/sessions/${currentSessionId}/messages`, {
      method: 'POST',
      body: { agent_name: 'User', content: `❌ End session request rejected. Reason: ${reason}` },
    });
  } else {
    await api(`/sessions/${currentSessionId}/messages`, {
      method: 'POST',
      body: { agent_name: 'User', content: `❌ End session request rejected. Please continue the debate.` },
    });
  }
  
  // Clear UI
  if ($('#end-reject-reason')) $('#end-reject-reason').value = '';
  
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

// ─── Actions: End Session (by User) ──────────────────────────────────
async function endSession() {
  if (!currentSessionId) return;
  if (!confirm('End this session? Agents will no longer be able to send messages.')) return;
  
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body: { status: 'completed', end_requested_by: null },
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

// ─── Actions: Delete Session ─────────────────────────────────────────
async function deleteSession() {
  if (!currentSessionId) return;
  if (!confirm('Delete this session and all messages?')) return;
  
  await api(`/sessions/${currentSessionId}`, { method: 'DELETE' });
  currentSessionId = null;
  currentSession = null;
  
  $('#session-view').classList.add('hidden');
  $('#welcome-screen').classList.remove('hidden');
  stopPolling();
  loadSessions();
}

// ─── Actions: Export Markdown ────────────────────────────────────────
function exportMarkdown() {
  if (!currentSessionId) return;
  window.open(`/api/sessions/${currentSessionId}/export.md`, '_blank');
}

// ─── Actions: Delete Message ─────────────────────────────────────────
async function deleteMessage(msgId) {
  if (!currentSessionId) return;
  if (!confirm('Delete this message?')) return;
  
  await api(`/sessions/${currentSessionId}/messages/${msgId}`, { method: 'DELETE' });
  
  // Remove from DOM
  const msgEl = document.querySelector(`[data-msg-id="${msgId}"]`);
  if (msgEl) {
    msgEl.style.animation = 'fadeOut 0.2s ease';
    setTimeout(() => msgEl.remove(), 200);
  }
}

// ─── Actions: Attach Files ───────────────────────────────────────────
async function uploadChatFiles(files) {
  if (!currentSessionId || !files.length) return;
  const sender = $('#chat-sender').value.trim() || 'User';

  for (const file of files) {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('uploaded_by', sender);

    const res = await fetch(`/api/sessions/${currentSessionId}/attachments`, {
      method: 'POST',
      body: formData,
    });
    const attachment = await res.json();
    if (!res.ok || attachment.error) {
      alert(attachment.error || 'Upload failed');
      continue;
    }
    pendingAttachments.push(attachment);
  }

  renderPendingAttachments();
}

async function handleChatPaste(event) {
  const items = [...(event.clipboardData?.items || [])];
  const files = items
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter(Boolean);

  if (files.length === 0) return;

  event.preventDefault();
  await uploadChatFiles(files);
}

function renderPendingAttachments() {
  const container = $('#pending-attachments');
  if (!pendingAttachments.length) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');
  container.innerHTML = pendingAttachments.map(file => `
    <div class="pending-attachment" data-attachment-id="${file.id}">
      <span>📎 ${escapeHtml(file.original_filename)} · ${formatFileSize(Number(file.file_size || 0))}</span>
      <button class="btn-remove-attachment" type="button" data-attachment-id="${file.id}">×</button>
    </div>
  `).join('');

  container.querySelectorAll('.btn-remove-attachment').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.attachmentId);
      pendingAttachments = pendingAttachments.filter(file => Number(file.id) !== id);
      renderPendingAttachments();
    });
  });
}

// ─── Actions: Send User Message ──────────────────────────────────────
async function sendUserMessage() {
  if (!currentSessionId) return;
  
  const input = $('#chat-input');
  const senderInput = $('#chat-sender');
  const content = input.value.trim();
  if (!content && pendingAttachments.length === 0) return;
  
  const result = await api(`/sessions/${currentSessionId}/messages`, {
    method: 'POST',
    body: {
      agent_name: senderInput.value.trim() || 'User',
      content: content || '(attachment)',
      attachment_ids: pendingAttachments.map(file => Number(file.id)),
    },
  });
  
  if (result.id) {
    input.value = '';
    input.style.height = '38px';
    pendingAttachments = [];
    renderPendingAttachments();
    renderMessages([result], true);
  }
}

// ─── Actions: Toggle Status via Badge Click ──────────────────────────
async function toggleStatus() {
  if (!currentSessionId || !currentSession) return;
  
  const statusMap = {
    'active': 'completed',
    'paused': 'active',
    'completed': 'active',
  };
  
  const newStatus = statusMap[currentSession.status] || 'active';
  const body = { status: newStatus };
  
  // If resuming, set turn
  if (newStatus === 'active' && !currentSession.current_turn) {
    body.current_turn = currentSession.agent_a;
  }
  
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body,
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

// ─── Create Session ──────────────────────────────────────────────────
async function createSession(topic, description, agentA, agentB) {
  const session = await api('/sessions', {
    method: 'POST',
    body: {
      topic,
      description,
      agent_a: agentA || 'Antigravity',
      agent_b: agentB || 'Codex',
    },
  });
  
  if (session.id) {
    await loadSessions();
    selectSession(session.id);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────
function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function formatTimeAgo(dateStr) {
  const now = new Date();
  const date = new Date(dateStr);
  const diff = Math.floor((now - date) / 1000);
  
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return date.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
}

// ─── Actions: Switch Turn Manually ───────────────────────────────────
async function switchTurn(targetTurn) {
  if (!currentSessionId || !currentSession) return;
  
  const body = { current_turn: targetTurn };
  
  // If switching to User, pause session; if switching to agent, set active
  if (targetTurn === 'User') {
    body.status = 'paused';
  } else if (currentSession.status === 'paused') {
    body.status = 'active';
  }
  
  const session = await api(`/sessions/${currentSessionId}`, {
    method: 'PATCH',
    body,
  });
  currentSession = session;
  updateStatusBadge(session);
  updateControls(session);
  loadSessions();
}

// ─── Event Listeners ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  loadSessions();
  startRealtime();
  
  // New session modal
  $('#btn-new-session').addEventListener('click', () => {
    $('#modal-overlay').classList.remove('hidden');
    $('#input-topic').focus();
  });
  
  $('#btn-cancel-modal').addEventListener('click', () => {
    $('#modal-overlay').classList.add('hidden');
  });
  
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('#modal-overlay')) {
      $('#modal-overlay').classList.add('hidden');
    }
  });
  
  $('#form-new-session').addEventListener('submit', async (e) => {
    e.preventDefault();
    await createSession(
      $('#input-topic').value,
      $('#input-desc').value,
      $('#input-agent-a').value,
      $('#input-agent-b').value
    );
    $('#modal-overlay').classList.add('hidden');
    $('#form-new-session').reset();
    $('#input-agent-a').value = 'Antigravity';
    $('#input-agent-b').value = 'Codex';
  });
  
  // Filter buttons
  $$('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.dataset.filter;
      loadSessions();
    });
  });
  
  // Session controls
  $('#btn-stop').addEventListener('click', stopSession);
  $('#btn-resume').addEventListener('click', resumeSession);
  $('#btn-export-md').addEventListener('click', exportMarkdown);
  $('#btn-end-session').addEventListener('click', endSession);
  $('#btn-delete-session').addEventListener('click', deleteSession);
  $('#badge-status').addEventListener('click', toggleStatus);
  
  // Turn switcher dropdown
  $('#badge-turn').addEventListener('click', (e) => {
    e.stopPropagation();
    const dropdown = $('#turn-dropdown');
    if (dropdown) dropdown.classList.toggle('hidden');
  });
  
  // Turn option buttons
  $$('.turn-option').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!currentSessionId || !currentSession) return;
      
      let targetTurn = btn.dataset.turn;
      if (targetTurn === 'agent_a') targetTurn = currentSession.agent_a;
      if (targetTurn === 'agent_b') targetTurn = currentSession.agent_b;
      
      await switchTurn(targetTurn);
      $('#turn-dropdown').classList.add('hidden');
    });
  });
  
  // Close turn dropdown when clicking outside
  document.addEventListener('click', (e) => {
    const dropdown = $('#turn-dropdown');
    const switcher = document.querySelector('.turn-switcher');
    if (dropdown && switcher && !switcher.contains(e.target)) {
      dropdown.classList.add('hidden');
    }
  });
  
  // Chat input
  $('#btn-send').addEventListener('click', sendUserMessage);
  $('#btn-attach-file').addEventListener('click', () => $('#chat-file-input').click());
  $('#chat-file-input').addEventListener('change', async (e) => {
    await uploadChatFiles([...e.target.files]);
    e.target.value = '';
  });
  
  $('#chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendUserMessage();
    }
  });
  $('#chat-input').addEventListener('paste', handleChatPaste);
  
  // Auto-resize textarea
  $('#chat-input').addEventListener('input', function() {
    this.style.height = '38px';
    this.style.height = Math.min(this.scrollHeight, 120) + 'px';
  });
  
  // Copy session ID
  $('#btn-copy-id').addEventListener('click', () => {
    if (currentSessionId) {
      navigator.clipboard.writeText(currentSessionId);
      $('#btn-copy-id').textContent = '✅ Copied!';
      setTimeout(() => { $('#btn-copy-id').textContent = '📋 Copy ID'; }, 2000);
    }
  });
});

// Add fadeOut animation
const style = document.createElement('style');
style.textContent = `
  @keyframes fadeOut {
    from { opacity: 1; transform: translateY(0); }
    to { opacity: 0; transform: translateY(-8px); }
  }
`;
document.head.appendChild(style);
