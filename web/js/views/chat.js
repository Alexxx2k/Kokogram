/**
 * Kokogram Chat Window Controller (HLD §1.5, §4.2, §4.3, §6; FS F_Chat_4–5, 9, 22–23; F_Group_24)
 *
 * Manages:
 *  - Message history loading (GET /chats/{chat_id}/messages?limit=30), newest->oldest reversed to oldest->newest.
 *  - Cursor pagination on scroll up (before=<next_cursor>) with scroll position preservation.
 *  - Group member username resolution (GET /chats/{chat_id}/members + GET /users/{user_id} fallback).
 *  - Marking chat as read (POST /chats/{chat_id}/read) and rendering ✓ / ✓✓ delivery/read statuses.
 */

import { api } from '../api.js';
import { renderFormattedText } from '../formatting.js';
import { formatApiError } from '../utils.js';

const HISTORY_PAGE_LIMIT = 30;
const SCROLL_TOP_THRESHOLD_PX = 48;

function getLocalDateKey(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateDivider(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const todayKey = getLocalDateKey(now.toISOString());
  const dateKey = getLocalDateKey(isoString);
  if (dateKey === todayKey) {
    return 'Сегодня';
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dateKey === getLocalDateKey(yesterday.toISOString())) {
    return 'Вчера';
  }

  return date.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: 'long',
    year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}

function formatMessageTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function formatMessageFullDateTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function initChatView() {
  const messagesEl = document.getElementById('chat-messages');
  const historyLoaderEl = document.getElementById('chat-history-loader');
  const messagesListEl = document.getElementById('chat-messages-list');

  const state = {
    isActive: false,
    sessionEpoch: 0,
    chatEpoch: 0,
    currentUser: null,
    activeChat: null,
    messages: [],
    messageMap: new Map(),
    nextCursor: null,
    loadingInitial: false,
    loadingOlder: false,
    initialError: null,
    olderError: null,
    userProfiles: new Map(),
    pendingUserFetches: new Set(),
  };

  /* ==========================================================================
     User Profile Cache & Sender Label Resolution
     ========================================================================== */

  function seedUserProfile(user) {
    if (user && typeof user.id === 'string' && user.id) {
      state.userProfiles.set(user.id, user);
    }
  }

  function formatUsername(userId) {
    if (!userId) return '@unknown';
    if (state.currentUser?.id === userId && state.currentUser.username) {
      return `@${state.currentUser.username}`;
    }
    const profile = state.userProfiles.get(userId);
    if (profile?.username) {
      return `@${profile.username}`;
    }
    return `@${String(userId).slice(0, 8)}`;
  }

  function refreshSenderLabelsInDom(userId) {
    if (!messagesListEl || !userId) return;
    const formatted = formatUsername(userId);
    const labelNodes = messagesListEl.querySelectorAll('.message-sender[data-sender-user-id]');
    for (const node of labelNodes) {
      if (node.dataset.senderUserId === userId) {
        node.textContent = formatted;
      }
    }
  }

  async function resolveMissingSenders(messages, chatToken, sessEpoch) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const isGroup = state.activeChat?.type === 'group';
    if (!isGroup) return;

    const missingIds = new Set();
    for (const msg of messages) {
      if (
        msg?.sender_id &&
        msg.sender_id !== state.currentUser?.id &&
        !state.userProfiles.has(msg.sender_id) &&
        !state.pendingUserFetches.has(msg.sender_id)
      ) {
        missingIds.add(msg.sender_id);
      }
    }

    if (missingIds.size === 0) return;

    await Promise.allSettled(
      [...missingIds].map(async (userId) => {
        state.pendingUserFetches.add(userId);
        try {
          const user = await api.get(`/users/${encodeURIComponent(userId)}`);
          if (sessEpoch !== state.sessionEpoch || !state.isActive) return;
          seedUserProfile(user);
          if (chatToken === state.chatEpoch) {
            refreshSenderLabelsInDom(userId);
          }
        } catch {
          // Keep fallback short ID label if user lookup fails
        } finally {
          state.pendingUserFetches.delete(userId);
        }
      }),
    );
  }

  /* ==========================================================================
     DOM Builders (Strictly without innerHTML)
     ========================================================================== */

  function createDateDivider(isoString) {
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-date-divider';
    wrapper.dataset.dateKey = getLocalDateKey(isoString);

    const label = document.createElement('span');
    label.className = 'chat-date-divider-label';
    label.textContent = formatDateDivider(isoString);

    wrapper.appendChild(label);
    return wrapper;
  }

  function createMessageRow(msg) {
    const isOwn = Boolean(state.currentUser && msg.sender_id === state.currentUser.id);
    const isGroup = state.activeChat?.type === 'group';

    const row = document.createElement('div');
    row.className = isOwn ? 'message-row is-own' : 'message-row is-peer';
    row.dataset.messageId = msg.id;
    row.dataset.senderId = msg.sender_id;
    row.dataset.dateKey = getLocalDateKey(msg.created_at);

    const bubble = document.createElement('article');
    bubble.className = isOwn ? 'message-bubble is-own' : 'message-bubble is-peer';

    if (isGroup && !isOwn) {
      const senderEl = document.createElement('div');
      senderEl.className = 'message-sender';
      senderEl.dataset.senderUserId = msg.sender_id;
      senderEl.textContent = formatUsername(msg.sender_id);
      bubble.appendChild(senderEl);
    }

    if (typeof msg.text === 'string' && msg.text.length > 0) {
      const textEl = document.createElement('div');
      textEl.className = 'message-text';
      textEl.appendChild(renderFormattedText(msg.text, msg.entities || []));
      bubble.appendChild(textEl);
    } else if (msg.attachment) {
      const attStub = document.createElement('div');
      attStub.className = 'message-attachment-stub';
      attStub.textContent =
        msg.attachment.kind === 'gif'
          ? '[GIF-анимация]'
          : `[Файл: ${msg.attachment.file_name || 'вложение'}]`;
      bubble.appendChild(attStub);
    }

    const metaEl = document.createElement('div');
    metaEl.className = 'message-meta';

    if (msg.edited_at) {
      const editedEl = document.createElement('span');
      editedEl.className = 'message-edited';
      editedEl.textContent = 'edited';
      metaEl.appendChild(editedEl);
    }

    const timeEl = document.createElement('time');
    timeEl.className = 'message-time';
    timeEl.dateTime = msg.created_at || '';
    timeEl.textContent = formatMessageTime(msg.created_at);
    timeEl.title = formatMessageFullDateTime(msg.created_at);
    metaEl.appendChild(timeEl);

    if (isOwn) {
      const statusEl = document.createElement('span');
      const isRead = msg.status === 'read';
      statusEl.className = isRead ? 'message-status is-read' : 'message-status is-sent';
      statusEl.textContent = isRead ? '✓✓' : '✓';
      statusEl.title = isRead ? 'Прочитано' : 'Отправлено';
      statusEl.setAttribute('aria-label', isRead ? 'Прочитано' : 'Отправлено');
      metaEl.appendChild(statusEl);
    }

    bubble.appendChild(metaEl);
    row.appendChild(bubble);
    return row;
  }

  function renderHistoryLoader() {
    if (!historyLoaderEl) return;
    historyLoaderEl.textContent = '';
    historyLoaderEl.classList.remove('is-visible', 'is-error');

    if (!state.activeChat || state.loadingInitial || state.initialError) {
      return;
    }

    if (state.loadingOlder) {
      historyLoaderEl.classList.add('is-visible');
      const loadingText = document.createElement('span');
      loadingText.textContent = 'Загрузка ранних сообщений...';
      historyLoaderEl.appendChild(loadingText);
      return;
    }

    if (state.olderError) {
      historyLoaderEl.classList.add('is-visible', 'is-error');
      const errSpan = document.createElement('span');
      errSpan.textContent = state.olderError;
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'chat-history-btn';
      retryBtn.textContent = 'Повторить';
      retryBtn.addEventListener('click', () => loadOlderMessages());
      historyLoaderEl.appendChild(errSpan);
      historyLoaderEl.appendChild(retryBtn);
      return;
    }

    if (state.nextCursor) {
      historyLoaderEl.classList.add('is-visible');
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'chat-history-btn';
      loadBtn.textContent = 'Загрузить предыдущие сообщения';
      loadBtn.addEventListener('click', () => loadOlderMessages());
      historyLoaderEl.appendChild(loadBtn);
      return;
    }

    if (state.messages.length > 0) {
      historyLoaderEl.classList.add('is-visible');
      const startSpan = document.createElement('span');
      startSpan.className = 'chat-history-start';
      startSpan.textContent = 'Начало переписки';
      historyLoaderEl.appendChild(startSpan);
    }
  }

  function renderInitialFeed() {
    if (!messagesListEl) return;
    messagesListEl.textContent = '';

    if (!state.activeChat) {
      renderHistoryLoader();
      return;
    }

    if (state.loadingInitial) {
      renderHistoryLoader();
      const stateEl = document.createElement('div');
      stateEl.className = 'chat-feed-state';
      stateEl.textContent = 'Загрузка сообщений...';
      messagesListEl.appendChild(stateEl);
      return;
    }

    if (state.initialError) {
      renderHistoryLoader();
      const errEl = document.createElement('div');
      errEl.className = 'chat-feed-state is-error';

      const msgEl = document.createElement('div');
      msgEl.textContent = state.initialError;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-cyan btn-sm';
      retryBtn.textContent = 'Повторить';
      retryBtn.addEventListener('click', () => {
        if (state.activeChat) {
          loadInitialHistory(state.activeChat);
        }
      });

      errEl.appendChild(msgEl);
      errEl.appendChild(retryBtn);
      messagesListEl.appendChild(errEl);
      return;
    }

    if (state.messages.length === 0) {
      renderHistoryLoader();
      const emptyEl = document.createElement('div');
      emptyEl.className = 'chat-feed-state';
      emptyEl.textContent = 'Сообщений пока нет. Напишите первым!';
      messagesListEl.appendChild(emptyEl);
      return;
    }

    const fragment = document.createDocumentFragment();
    let prevDateKey = '';
    for (const msg of state.messages) {
      const dateKey = getLocalDateKey(msg.created_at);
      if (dateKey && dateKey !== prevDateKey) {
        fragment.appendChild(createDateDivider(msg.created_at));
        prevDateKey = dateKey;
      }
      fragment.appendChild(createMessageRow(msg));
    }

    messagesListEl.appendChild(fragment);
    renderHistoryLoader();
  }

  function prependOlderMessagesToDom(olderMessages) {
    if (!messagesListEl || !olderMessages || olderMessages.length === 0) {
      renderHistoryLoader();
      return;
    }

    const firstRow = messagesListEl.querySelector('.message-row');
    const firstRowDateKey = firstRow?.dataset.dateKey || '';
    const lastOlderDateKey = getLocalDateKey(olderMessages[olderMessages.length - 1].created_at);

    if (firstRowDateKey && lastOlderDateKey === firstRowDateKey) {
      const firstDivider = messagesListEl.firstElementChild;
      if (
        firstDivider &&
        firstDivider.classList.contains('chat-date-divider') &&
        firstDivider.dataset.dateKey === firstRowDateKey
      ) {
        firstDivider.remove();
      }
    }

    const fragment = document.createDocumentFragment();
    let prevDateKey = '';
    for (const msg of olderMessages) {
      const dateKey = getLocalDateKey(msg.created_at);
      if (dateKey && dateKey !== prevDateKey) {
        fragment.appendChild(createDateDivider(msg.created_at));
        prevDateKey = dateKey;
      }
      fragment.appendChild(createMessageRow(msg));
    }

    messagesListEl.prepend(fragment);
    renderHistoryLoader();
  }

  function scrollToBottom() {
    if (!messagesEl) return;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  /* ==========================================================================
     API Operations
     ========================================================================== */

  async function markChatRead(chatId, chatToken, sessEpoch) {
    if (!chatId || !state.isActive) return;
    try {
      await api.post(`/chats/${encodeURIComponent(chatId)}/read`);
      if (chatToken !== state.chatEpoch || sessEpoch !== state.sessionEpoch) {
        return;
      }
    } catch (err) {
      console.warn('[ChatView] Failed to mark chat read:', err);
    }
  }

  async function loadInitialHistory(chat) {
    if (!chat?.id || !state.isActive) return;

    state.chatEpoch += 1;
    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;
    const chatId = chat.id;

    state.messages = [];
    state.messageMap.clear();
    state.nextCursor = null;
    state.loadingInitial = true;
    state.loadingOlder = false;
    state.initialError = null;
    state.olderError = null;

    seedUserProfile(state.currentUser);
    if (chat.peer) {
      seedUserProfile(chat.peer);
    }

    renderInitialFeed();

    const historyPromise = api.get(
      `/chats/${encodeURIComponent(chatId)}/messages?limit=${HISTORY_PAGE_LIMIT}`,
    );
    const membersPromise =
      chat.type === 'group'
        ? api.get(`/chats/${encodeURIComponent(chatId)}/members`)
        : Promise.resolve(null);

    const [historyResult, membersResult] = await Promise.allSettled([
      historyPromise,
      membersPromise,
    ]);

    if (
      !state.isActive ||
      chatToken !== state.chatEpoch ||
      sessEpoch !== state.sessionEpoch ||
      state.activeChat?.id !== chatId
    ) {
      return;
    }

    if (membersResult.status === 'fulfilled' && Array.isArray(membersResult.value?.items)) {
      for (const member of membersResult.value.items) {
        seedUserProfile(member?.user);
      }
    }

    state.loadingInitial = false;

    if (historyResult.status === 'rejected') {
      state.initialError = formatApiError(
        historyResult.reason,
        'Не удалось загрузить историю сообщений',
      );
      renderInitialFeed();
      return;
    }

    const payload = historyResult.value || {};
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const ordered = [...rawItems].reverse();

    for (const msg of ordered) {
      if (msg?.id && !state.messageMap.has(msg.id)) {
        state.messageMap.set(msg.id, msg);
        state.messages.push(msg);
      }
    }
    state.nextCursor = payload.next_cursor || null;

    renderInitialFeed();
    scrollToBottom();

    resolveMissingSenders(state.messages, chatToken, sessEpoch);
    markChatRead(chatId, chatToken, sessEpoch);
  }

  async function loadOlderMessages() {
    if (
      !state.isActive ||
      !state.activeChat ||
      state.loadingInitial ||
      state.loadingOlder ||
      !state.nextCursor
    ) {
      return;
    }

    const chatId = state.activeChat.id;
    const cursor = state.nextCursor;
    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;

    state.loadingOlder = true;
    state.olderError = null;
    renderHistoryLoader();

    try {
      const url = `/chats/${encodeURIComponent(chatId)}/messages?limit=${HISTORY_PAGE_LIMIT}&before=${encodeURIComponent(cursor)}`;
      const payload = await api.get(url);

      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }

      state.loadingOlder = false;
      const rawItems = Array.isArray(payload?.items) ? payload.items : [];
      const olderOrdered = [...rawItems]
        .reverse()
        .filter((msg) => msg?.id && !state.messageMap.has(msg.id));

      for (const msg of olderOrdered) {
        state.messageMap.set(msg.id, msg);
      }
      state.messages = [...olderOrdered, ...state.messages];
      state.nextCursor = payload?.next_cursor || null;

      if (messagesEl) {
        const prevScrollHeight = messagesEl.scrollHeight;
        const prevScrollTop = messagesEl.scrollTop;
        prependOlderMessagesToDom(olderOrdered);
        messagesEl.scrollTop = prevScrollTop + (messagesEl.scrollHeight - prevScrollHeight);
      } else {
        prependOlderMessagesToDom(olderOrdered);
      }

      resolveMissingSenders(olderOrdered, chatToken, sessEpoch);
    } catch (err) {
      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }
      state.loadingOlder = false;
      state.olderError = formatApiError(err, 'Не удалось загрузить ранние сообщения');
      renderHistoryLoader();
    }
  }

  /* ==========================================================================
     Event Listeners
     ========================================================================== */

  if (messagesEl) {
    messagesEl.addEventListener('scroll', () => {
      if (
        messagesEl.scrollTop <= SCROLL_TOP_THRESHOLD_PX &&
        state.nextCursor &&
        !state.loadingInitial &&
        !state.loadingOlder &&
        !state.olderError
      ) {
        loadOlderMessages();
      }
    });
  }

  /* ==========================================================================
     Public API
     ========================================================================== */

  function setCurrentUser(user) {
    state.currentUser = user || null;
    seedUserProfile(state.currentUser);
    if (state.currentUser?.id) {
      refreshSenderLabelsInDom(state.currentUser.id);
    }
  }

  function clear() {
    state.chatEpoch += 1;
    state.activeChat = null;
    state.messages = [];
    state.messageMap.clear();
    state.nextCursor = null;
    state.loadingInitial = false;
    state.loadingOlder = false;
    state.initialError = null;
    state.olderError = null;
    renderInitialFeed();
  }

  function openChat(chat) {
    if (!chat || !chat.id) {
      clear();
      return;
    }

    if (state.activeChat && state.activeChat.id === chat.id) {
      state.activeChat = chat;
      if (chat.peer) {
        seedUserProfile(chat.peer);
      }
      return;
    }

    state.activeChat = chat;
    loadInitialHistory(chat);
  }

  function activate(user) {
    if (!state.isActive) {
      state.sessionEpoch += 1;
    }
    state.isActive = true;
    setCurrentUser(user);
  }

  function deactivate() {
    state.isActive = false;
    state.sessionEpoch += 1;
    state.currentUser = null;
    state.userProfiles.clear();
    state.pendingUserFetches.clear();
    clear();
  }

  return {
    activate,
    deactivate,
    setCurrentUser,
    openChat,
    clear,
  };
}
