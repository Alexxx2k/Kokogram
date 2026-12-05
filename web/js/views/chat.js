/**
 * Kokogram Chat Window Controller (HLD §1.5, §4.2, §4.3, §6; FS F_Chat_2–5, 9, 13–16, 19, 22–23; F_Group_24)
 *
 * Manages:
 *  - Message history loading (GET /chats/{chat_id}/messages?limit=30), newest->oldest reversed to oldest->newest.
 *  - Cursor pagination on scroll up (before=<next_cursor>) with scroll position preservation.
 *  - Group member username resolution (GET /chats/{chat_id}/members + GET /users/{user_id} fallback).
 *  - Marking chat as read (POST /chats/{chat_id}/read) and rendering ✓ / ✓✓ delivery/read statuses.
 *  - Message composer: 2000 code-point counter, B/I/S formatting toolbar, emoji panel & text sending.
 */

import { ApiError, api } from '../api.js';
import {
  EMOJI_LIST,
  ENTITY_TYPES,
  MAX_MESSAGE_LENGTH,
  applyStyle,
  applyTextEdit,
  codePointLength,
  codePointToUtf16Offset,
  insertEmoji,
  normalizeEntities,
  recalculateEntitiesOnTextChange,
  renderFormattedText,
  sliceByCodePoints,
  toggleStyle,
  utf16ToCodePointOffset,
} from '../formatting.js';
import { formatApiError } from '../utils.js';

const HISTORY_PAGE_LIMIT = 30;
const SCROLL_TOP_THRESHOLD_PX = 48;
const MAX_COMPOSER_HEIGHT_PX = 128;
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const REPLY_PREVIEW_LIMIT = 50;

function computeInsertedCodePointRange(oldText, newText, newCursorOffset) {
  const prevChars = Array.from(typeof oldText === 'string' ? oldText : String(oldText ?? ''));
  const nextChars = Array.from(typeof newText === 'string' ? newText : String(newText ?? ''));

  let prefix = 0;
  const minLen = Math.min(prevChars.length, nextChars.length);
  const cursor = Number.isFinite(newCursorOffset)
    ? Math.max(0, Math.min(Math.trunc(newCursorOffset), nextChars.length))
    : null;
  const insertedDelta = Math.max(0, nextChars.length - prevChars.length);
  const maxPrefix =
    cursor !== null ? Math.max(0, Math.min(cursor - insertedDelta, minLen)) : minLen;

  while (prefix < maxPrefix && prevChars[prefix] === nextChars[prefix]) {
    prefix += 1;
  }

  const minNextEnd = cursor !== null ? Math.max(prefix, cursor) : prefix;
  let prevEnd = prevChars.length;
  let nextEnd = nextChars.length;
  while (
    prevEnd > prefix &&
    nextEnd > minNextEnd &&
    prevChars[prevEnd - 1] === nextChars[nextEnd - 1]
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  return nextEnd > prefix ? [prefix, nextEnd] : null;
}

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

export function initChatView({ onToast } = {}) {
  const messagesEl = document.getElementById('chat-messages');
  const historyLoaderEl = document.getElementById('chat-history-loader');
  const messagesListEl = document.getElementById('chat-messages-list');

  // Composer, Banner, Emoji & Context Menu (Steps 2-3)
  const composerFormEl = document.getElementById('chat-composer');
  const composerBannerEl = document.getElementById('chat-composer-banner');
  const composerBannerTitleEl = document.getElementById('chat-composer-banner-title');
  const composerBannerPreviewEl = document.getElementById('chat-composer-banner-preview');
  const btnCancelComposerMode = document.getElementById('btn-cancel-composer-mode');
  const composerErrorEl = document.getElementById('chat-composer-error');
  const formatPreviewEl = document.getElementById('chat-format-preview');
  const charCounterEl = document.getElementById('chat-char-counter');
  const formatButtons = Array.from(document.querySelectorAll('.chat-format-btn[data-style]'));
  const btnEmojiToggle = document.getElementById('btn-chat-emoji');
  const emojiPanelEl = document.getElementById('chat-emoji-panel');
  const btnCloseEmojiPanel = document.getElementById('btn-close-emoji-panel');
  const emojiGridEl = document.getElementById('chat-emoji-grid');
  const inputEl = document.getElementById('chat-input');
  const sendBtnEl = document.getElementById('btn-chat-send');
  const contextMenuEl = document.getElementById('chat-context-menu');
  const ctxReplyBtn = document.getElementById('ctx-msg-reply');
  const ctxEditBtn = document.getElementById('ctx-msg-edit');
  const ctxDeleteMeBtn = document.getElementById('ctx-msg-delete-me');
  const ctxDeleteAllBtn = document.getElementById('ctx-msg-delete-all');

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
    draftText: '',
    draftEntities: [],
    pendingStyles: new Set(),
    pendingStylesCursor: null,
    emojiPanelOpen: false,
    sending: false,
    replyTo: null,
    editingMessage: null,
    contextMenuMessageId: null,
    highlightTimer: null,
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
    const labelNodes = messagesListEl.querySelectorAll('[data-sender-user-id]');
    for (const node of labelNodes) {
      if (node.dataset.senderUserId === userId) {
        node.textContent = node.classList.contains('message-reply-sender')
          ? `↩ Ответ на: ${formatted}`
          : formatted;
      }
    }
    if (state.replyTo?.sender_id === userId) {
      updateComposerBanner();
    }
  }

  async function resolveMissingSenders(messages, chatToken, sessEpoch) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const isGroup = state.activeChat?.type === 'group';

    const missingIds = new Set();
    for (const msg of messages) {
      if (
        isGroup &&
        msg?.sender_id &&
        msg.sender_id !== state.currentUser?.id &&
        !state.userProfiles.has(msg.sender_id) &&
        !state.pendingUserFetches.has(msg.sender_id)
      ) {
        missingIds.add(msg.sender_id);
      }
      const replySenderId = !msg?.reply_to?.deleted ? msg?.reply_to?.sender_id : null;
      if (
        replySenderId &&
        replySenderId !== state.currentUser?.id &&
        !state.userProfiles.has(replySenderId) &&
        !state.pendingUserFetches.has(replySenderId)
      ) {
        missingIds.add(replySenderId);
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

    const menuTrigger = document.createElement('button');
    menuTrigger.type = 'button';
    menuTrigger.className = 'message-menu-trigger';
    menuTrigger.textContent = '⋮';
    menuTrigger.title = 'Действия с сообщением';
    menuTrigger.setAttribute('aria-label', 'Действия с сообщением');
    menuTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = menuTrigger.getBoundingClientRect();
      openContextMenu(msg, rect.right, rect.bottom + 4);
    });
    bubble.appendChild(menuTrigger);

    bubble.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(msg, e.clientX, e.clientY);
    });

    if (isGroup && !isOwn) {
      const senderEl = document.createElement('div');
      senderEl.className = 'message-sender';
      senderEl.dataset.senderUserId = msg.sender_id;
      senderEl.textContent = formatUsername(msg.sender_id);
      bubble.appendChild(senderEl);
    }

    if (msg.reply_to) {
      if (msg.reply_to.deleted) {
        const deletedReplyEl = document.createElement('div');
        deletedReplyEl.className = 'message-reply is-deleted';
        deletedReplyEl.textContent = '🚫 Сообщение удалено';
        bubble.appendChild(deletedReplyEl);
      } else {
        const replyEl = document.createElement('div');
        replyEl.className = 'message-reply';
        if (msg.reply_to.message_id) {
          replyEl.setAttribute('role', 'button');
          replyEl.tabIndex = 0;
          replyEl.title = 'Перейти к исходному сообщению';
          const handleJump = () => scrollToMessageById(msg.reply_to.message_id);
          replyEl.addEventListener('click', handleJump);
          replyEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleJump();
            }
          });
        }

        const replySenderEl = document.createElement('div');
        replySenderEl.className = 'message-reply-sender';
        if (msg.reply_to.sender_id) {
          replySenderEl.dataset.senderUserId = msg.reply_to.sender_id;
          replySenderEl.textContent = `↩ Ответ на: ${formatUsername(msg.reply_to.sender_id)}`;
        } else {
          replySenderEl.textContent = '↩ Ответ на сообщение';
        }

        const replyTextEl = document.createElement('div');
        replyTextEl.className = 'message-reply-text';
        replyTextEl.textContent = msg.reply_to.text_preview || '[Вложение]';

        replyEl.appendChild(replySenderEl);
        replyEl.appendChild(replyTextEl);
        bubble.appendChild(replyEl);
      }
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

  function appendMessageToDom(msg) {
    if (!messagesListEl || !msg?.id || state.messageMap.has(msg.id)) {
      return;
    }

    const wasEmpty = state.messages.length === 0;
    state.messageMap.set(msg.id, msg);
    state.messages.push(msg);

    if (wasEmpty) {
      messagesListEl.textContent = '';
    }

    const lastRow = messagesListEl.lastElementChild;
    const prevDateKey = lastRow?.dataset?.dateKey || '';
    const msgDateKey = getLocalDateKey(msg.created_at);
    if (msgDateKey && msgDateKey !== prevDateKey) {
      messagesListEl.appendChild(createDateDivider(msg.created_at));
    }

    messagesListEl.appendChild(createMessageRow(msg));
    renderHistoryLoader();
  }

  function findMessageRow(messageId) {
    if (!messagesListEl || !messageId) return null;
    for (const child of messagesListEl.children) {
      if (child.classList.contains('message-row') && child.dataset.messageId === messageId) {
        return child;
      }
    }
    return null;
  }

  function replaceMessageInDom(updatedMsg) {
    if (!updatedMsg?.id) return;
    state.messageMap.set(updatedMsg.id, updatedMsg);
    const idx = state.messages.findIndex((m) => m.id === updatedMsg.id);
    if (idx >= 0) {
      state.messages[idx] = updatedMsg;
    }
    const existingRow = findMessageRow(updatedMsg.id);
    if (existingRow) {
      existingRow.replaceWith(createMessageRow(updatedMsg));
    }
  }

  function removeMessageFromDom(messageId) {
    if (!messageId) return;
    state.messageMap.delete(messageId);
    state.messages = state.messages.filter((m) => m.id !== messageId);

    const row = findMessageRow(messageId);
    if (row) {
      const prev = row.previousElementSibling;
      const next = row.nextElementSibling;
      row.remove();
      if (
        prev &&
        prev.classList.contains('chat-date-divider') &&
        (!next || next.classList.contains('chat-date-divider'))
      ) {
        prev.remove();
      }
    }

    if (state.messages.length === 0) {
      renderInitialFeed();
    } else {
      renderHistoryLoader();
    }
  }

  function notifyError(message) {
    if (typeof onToast === 'function') {
      onToast(message, 'error');
    } else {
      setComposerError(message);
    }
  }

  function scrollToMessageById(messageId) {
    const row = findMessageRow(messageId);
    if (!row) {
      notifyError('Исходное сообщение выше в истории — прокрутите ленту вверх');
      return;
    }

    if (state.highlightTimer) {
      clearTimeout(state.highlightTimer);
      state.highlightTimer = null;
    }
    if (messagesListEl) {
      for (const highlighted of messagesListEl.querySelectorAll('.message-row.is-highlighted')) {
        highlighted.classList.remove('is-highlighted');
      }
    }

    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('is-highlighted');
    state.highlightTimer = setTimeout(() => {
      row.classList.remove('is-highlighted');
      state.highlightTimer = null;
    }, 1600);
  }

  /* ==========================================================================
     Context Menu, Reply & Edit Modes
     ========================================================================== */

  function isWithinEditWindow(msg) {
    if (!msg?.created_at) return false;
    const createdMs = Date.parse(msg.created_at);
    if (Number.isNaN(createdMs)) return false;
    return Date.now() - createdMs <= EDIT_WINDOW_MS;
  }

  function buildMessagePreviewText(msg) {
    if (typeof msg?.text === 'string' && msg.text.trim()) {
      const singleLine = msg.text.replace(/\s+/g, ' ').trim();
      return codePointLength(singleLine) > REPLY_PREVIEW_LIMIT
        ? `${sliceByCodePoints(singleLine, 0, REPLY_PREVIEW_LIMIT)}...`
        : singleLine;
    }
    if (msg?.attachment) {
      if (msg.attachment.kind === 'gif') return '[GIF]';
      return msg.attachment.file_name ? `[Файл: ${msg.attachment.file_name}]` : '[Вложение]';
    }
    return '';
  }

  function buildReplyTextPreview(msg) {
    if (typeof msg?.text !== 'string' || !msg.text) {
      return null;
    }
    return codePointLength(msg.text) > REPLY_PREVIEW_LIMIT
      ? `${sliceByCodePoints(msg.text, 0, REPLY_PREVIEW_LIMIT)}...`
      : msg.text;
  }

  function updateComposerBanner() {
    if (!composerBannerEl) return;

    if (state.editingMessage) {
      composerBannerEl.classList.add('is-visible', 'is-edit');
      if (composerBannerTitleEl) {
        composerBannerTitleEl.textContent = '✏ Редактирование:';
      }
      if (composerBannerPreviewEl) {
        composerBannerPreviewEl.textContent =
          buildMessagePreviewText(state.editingMessage) || 'Сообщение';
      }
      if (sendBtnEl && !state.sending) {
        sendBtnEl.textContent = 'СОХРАНИТЬ';
      }
      return;
    }

    if (state.replyTo) {
      composerBannerEl.classList.remove('is-edit');
      composerBannerEl.classList.add('is-visible');
      if (composerBannerTitleEl) {
        composerBannerTitleEl.textContent = `↩ Ответ на ${formatUsername(state.replyTo.sender_id)}:`;
      }
      if (composerBannerPreviewEl) {
        composerBannerPreviewEl.textContent =
          buildMessagePreviewText(state.replyTo) || '[Вложение]';
      }
      if (sendBtnEl && !state.sending) {
        sendBtnEl.textContent = 'ОТПРАВИТЬ';
      }
      return;
    }

    composerBannerEl.classList.remove('is-visible', 'is-edit');
    if (composerBannerTitleEl) composerBannerTitleEl.textContent = '';
    if (composerBannerPreviewEl) composerBannerPreviewEl.textContent = '';
    if (sendBtnEl && !state.sending) {
      sendBtnEl.textContent = 'ОТПРАВИТЬ';
    }
  }

  function cancelComposerMode() {
    if (state.editingMessage) {
      state.editingMessage = null;
      resetComposerDraft();
    } else if (state.replyTo) {
      state.replyTo = null;
    }
    updateComposerBanner();
  }

  function startReply(msg) {
    if (!msg?.id) return;
    if (state.editingMessage) {
      state.editingMessage = null;
      resetComposerDraft();
    }
    state.replyTo = msg;
    setComposerError('');
    updateComposerBanner();
    inputEl?.focus();
  }

  function startEdit(msg) {
    if (!msg?.id) return;
    state.replyTo = null;
    state.editingMessage = msg;
    state.pendingStyles.clear();
    state.pendingStylesCursor = null;

    const rawText = typeof msg.text === 'string' ? msg.text : '';
    state.draftText = rawText;
    state.draftEntities = normalizeEntities(msg.entities || [], rawText);

    if (inputEl) {
      inputEl.value = rawText;
      const endUtf16 = inputEl.value.length;
      inputEl.focus();
      inputEl.setSelectionRange(endUtf16, endUtf16);
    }

    setComposerError('');
    autoResizeInput();
    updateCharCounter();
    updateFormatPreview();
    updateFormatToolbarState();
    updateComposerBanner();
  }

  function closeContextMenu() {
    state.contextMenuMessageId = null;
    if (contextMenuEl) {
      contextMenuEl.classList.remove('is-open');
      contextMenuEl.setAttribute('aria-hidden', 'true');
    }
  }

  function openContextMenu(msg, clientX, clientY) {
    if (!contextMenuEl || !msg?.id) return;

    const isOwn = Boolean(state.currentUser && msg.sender_id === state.currentUser.id);
    const canEdit = isOwn && isWithinEditWindow(msg);

    state.contextMenuMessageId = msg.id;

    if (ctxReplyBtn) ctxReplyBtn.hidden = false;
    if (ctxEditBtn) ctxEditBtn.hidden = !canEdit;
    if (ctxDeleteMeBtn) ctxDeleteMeBtn.hidden = !isOwn;
    if (ctxDeleteAllBtn) ctxDeleteAllBtn.hidden = !isOwn;

    contextMenuEl.classList.add('is-open');
    contextMenuEl.setAttribute('aria-hidden', 'false');

    const menuWidth = contextMenuEl.offsetWidth || 220;
    const menuHeight = contextMenuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(clientX, window.innerWidth - menuWidth - 8));
    const top = Math.max(8, Math.min(clientY, window.innerHeight - menuHeight - 8));

    contextMenuEl.style.left = `${left}px`;
    contextMenuEl.style.top = `${top}px`;
  }

  /* ==========================================================================
     Composer, Formatting (B/I/S) & Emoji Panel
     ========================================================================== */

  function setComposerError(message) {
    if (!composerErrorEl) return;
    if (!message) {
      composerErrorEl.textContent = '';
      composerErrorEl.classList.remove('is-visible');
      return;
    }
    composerErrorEl.textContent = message;
    composerErrorEl.classList.add('is-visible');
  }

  function autoResizeInput() {
    if (!inputEl) return;
    if (!inputEl.value) {
      inputEl.style.height = '';
      return;
    }
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, MAX_COMPOSER_HEIGHT_PX)}px`;
  }

  function updateCharCounter() {
    if (!charCounterEl) return;
    const len = codePointLength(state.draftText);
    charCounterEl.textContent = `Длина: ${len} / ${MAX_MESSAGE_LENGTH} симв.`;
    charCounterEl.classList.toggle('is-limit', len === MAX_MESSAGE_LENGTH);
    charCounterEl.classList.toggle('is-over', len > MAX_MESSAGE_LENGTH);
  }

  function updateFormatPreview() {
    if (!formatPreviewEl) return;
    const normalized = normalizeEntities(state.draftEntities, state.draftText);
    formatPreviewEl.textContent = '';

    if (!state.draftText || normalized.length === 0) {
      formatPreviewEl.classList.remove('is-visible');
      return;
    }

    const label = document.createElement('span');
    label.className = 'chat-format-preview-label';
    label.textContent = 'Формат:';
    formatPreviewEl.appendChild(label);
    formatPreviewEl.appendChild(renderFormattedText(state.draftText, normalized));
    formatPreviewEl.classList.add('is-visible');
  }

  function isStyleActiveAtSelection(style) {
    if (!inputEl) return false;
    const startUtf16 = inputEl.selectionStart ?? 0;
    const endUtf16 = inputEl.selectionEnd ?? 0;
    const startCp = utf16ToCodePointOffset(state.draftText, startUtf16);
    const endCp = utf16ToCodePointOffset(state.draftText, endUtf16);

    if (endCp > startCp) {
      return state.draftEntities.some(
        (entity) =>
          entity.type === style &&
          entity.offset <= startCp &&
          entity.offset + entity.length >= endCp,
      );
    }

    if (state.pendingStylesCursor === startCp) {
      return state.pendingStyles.has(style);
    }

    return state.draftEntities.some(
      (entity) =>
        entity.type === style &&
        entity.offset < startCp &&
        entity.offset + entity.length >= startCp,
    );
  }

  function updateFormatToolbarState() {
    for (const btn of formatButtons) {
      const style = btn.dataset.style;
      const active = Boolean(style && isStyleActiveAtSelection(style));
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function syncPendingStylesWithCaret() {
    if (!inputEl) return;
    const startUtf16 = inputEl.selectionStart ?? 0;
    const endUtf16 = inputEl.selectionEnd ?? 0;
    const startCp = utf16ToCodePointOffset(state.draftText, startUtf16);
    const endCp = utf16ToCodePointOffset(state.draftText, endUtf16);

    if (startCp !== endCp || state.pendingStylesCursor !== startCp) {
      state.pendingStyles.clear();
      state.pendingStylesCursor = null;
    }
    updateFormatToolbarState();
  }

  function resetComposerDraft() {
    state.draftText = '';
    state.draftEntities = [];
    state.pendingStyles.clear();
    state.pendingStylesCursor = null;
    if (inputEl) {
      inputEl.value = '';
    }
    setComposerError('');
    autoResizeInput();
    updateCharCounter();
    updateFormatPreview();
    updateFormatToolbarState();
  }

  function toggleEmojiPanel(forceOpen) {
    const next = typeof forceOpen === 'boolean' ? forceOpen : !state.emojiPanelOpen;
    state.emojiPanelOpen = next;
    if (emojiPanelEl) {
      emojiPanelEl.classList.toggle('is-open', next);
      emojiPanelEl.setAttribute('aria-hidden', next ? 'false' : 'true');
    }
    if (btnEmojiToggle) {
      btnEmojiToggle.classList.toggle('is-active', next);
      btnEmojiToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    }
  }

  function renderEmojiGrid() {
    if (!emojiGridEl) return;
    emojiGridEl.textContent = '';

    for (const emoji of EMOJI_LIST) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-emoji-btn';
      btn.textContent = emoji;
      btn.title = emoji;
      btn.setAttribute('aria-label', `Вставить эмодзи ${emoji}`);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
      });
      btn.addEventListener('click', () => handleEmojiPick(emoji));
      emojiGridEl.appendChild(btn);
    }
  }

  function handleInputChange() {
    if (!inputEl) return;
    const nextText = inputEl.value;
    const caretUtf16 = inputEl.selectionStart ?? nextText.length;
    const caretCp = utf16ToCodePointOffset(nextText, caretUtf16);

    let nextEntities = recalculateEntitiesOnTextChange(
      state.draftText,
      nextText,
      state.draftEntities,
      caretCp,
    );

    if (state.pendingStyles.size > 0) {
      const range = computeInsertedCodePointRange(state.draftText, nextText, caretCp);
      if (range) {
        for (const style of state.pendingStyles) {
          nextEntities = applyStyle(nextText, nextEntities, range[0], range[1], style);
        }
      }
      state.pendingStylesCursor = caretCp;
    }

    state.draftText = nextText;
    state.draftEntities = nextEntities;
    setComposerError('');
    autoResizeInput();
    updateCharCounter();
    updateFormatPreview();
    updateFormatToolbarState();
  }

  function handleToggleStyle(style) {
    if (!inputEl || !state.activeChat || !ENTITY_TYPES.includes(style)) {
      return;
    }

    const startUtf16 = inputEl.selectionStart ?? 0;
    const endUtf16 = inputEl.selectionEnd ?? 0;
    const startCp = utf16ToCodePointOffset(state.draftText, startUtf16);
    const endCp = utf16ToCodePointOffset(state.draftText, endUtf16);

    if (endCp > startCp) {
      state.pendingStyles.clear();
      state.pendingStylesCursor = null;
      state.draftEntities = toggleStyle(state.draftText, state.draftEntities, startCp, endCp, style);
      inputEl.focus();
      inputEl.setSelectionRange(startUtf16, endUtf16);
    } else {
      if (state.pendingStylesCursor !== startCp) {
        state.pendingStyles.clear();
        for (const existingStyle of ENTITY_TYPES) {
          const covered = state.draftEntities.some(
            (entity) =>
              entity.type === existingStyle &&
              entity.offset < startCp &&
              entity.offset + entity.length >= startCp,
          );
          if (covered) {
            state.pendingStyles.add(existingStyle);
          }
        }
        state.pendingStylesCursor = startCp;
      }

      if (state.pendingStyles.has(style)) {
        state.pendingStyles.delete(style);
      } else {
        state.pendingStyles.add(style);
      }
      inputEl.focus();
    }

    updateFormatPreview();
    updateFormatToolbarState();
  }

  function handleEmojiPick(emoji) {
    if (!inputEl || !state.activeChat) return;

    const startUtf16 = inputEl.selectionStart ?? state.draftText.length;
    const endUtf16 = inputEl.selectionEnd ?? state.draftText.length;
    const startCp = utf16ToCodePointOffset(state.draftText, startUtf16);
    const endCp = utf16ToCodePointOffset(state.draftText, endUtf16);

    const res =
      startCp === endCp
        ? insertEmoji(state.draftText, state.draftEntities, startCp, emoji)
        : applyTextEdit(state.draftText, state.draftEntities, startCp, endCp, emoji);

    if (codePointLength(res.text) > MAX_MESSAGE_LENGTH) {
      setComposerError('Ошибка (text_too_long): Длина сообщения не должна превышать 2000 символов');
      inputEl.focus();
      return;
    }

    let nextEntities = res.entities;
    if (state.pendingStyles.size > 0 && state.pendingStylesCursor === startCp) {
      const insertedLen = codePointLength(emoji);
      for (const style of state.pendingStyles) {
        nextEntities = applyStyle(res.text, nextEntities, startCp, startCp + insertedLen, style);
      }
      state.pendingStylesCursor = res.cursorOffset;
    } else {
      state.pendingStyles.clear();
      state.pendingStylesCursor = null;
    }

    state.draftText = res.text;
    state.draftEntities = nextEntities;
    inputEl.value = res.text;

    const nextUtf16 = codePointToUtf16Offset(res.text, res.cursorOffset);
    inputEl.focus();
    inputEl.setSelectionRange(nextUtf16, nextUtf16);

    setComposerError('');
    autoResizeInput();
    updateCharCounter();
    updateFormatPreview();
    updateFormatToolbarState();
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

  async function handleDeleteMessage(msg, scope) {
    if (!state.isActive || !state.activeChat || !msg?.id) return;

    const chatId = state.activeChat.id;
    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;

    try {
      await api.delete(`/messages/${encodeURIComponent(msg.id)}?scope=${encodeURIComponent(scope)}`);

      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }

      removeMessageFromDom(msg.id);

      if (scope === 'all') {
        for (const candidate of [...state.messages]) {
          if (
            candidate?.reply_to &&
            !candidate.reply_to.deleted &&
            candidate.reply_to.message_id === msg.id
          ) {
            replaceMessageInDom({ ...candidate, reply_to: { deleted: true } });
          }
        }
      }

      if (state.editingMessage?.id === msg.id) {
        state.editingMessage = null;
        resetComposerDraft();
        updateComposerBanner();
      }
      if (state.replyTo?.id === msg.id) {
        state.replyTo = null;
        updateComposerBanner();
      }
    } catch (err) {
      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }
      notifyError(formatApiError(err, 'Не удалось удалить сообщение'));
    }
  }

  function mapValidationSendError(err, fallback) {
    if (err instanceof ApiError) {
      if (err.code === 'edit_window_expired') {
        return 'Ошибка (edit_window_expired): Редактировать сообщение можно только в течение 24 часов после отправки';
      }
      if (err.code === 'validation_error') {
        const reasons = (err.details || []).map((d) => d?.reason).filter(Boolean);
        if (reasons.includes('text_too_long')) {
          return 'Ошибка (text_too_long): Длина сообщения не должна превышать 2000 символов';
        }
        if (reasons.includes('message_empty')) {
          return 'Ошибка (message_empty): Сообщение не может быть пустым';
        }
        if (reasons.includes('out_of_bounds')) {
          return 'Ошибка (out_of_bounds): Некорректные границы форматирования';
        }
      }
    }
    return formatApiError(err, fallback);
  }

  async function handleSendSubmit(e) {
    if (e) e.preventDefault();
    if (!state.isActive || !state.activeChat || state.sending) {
      return;
    }

    const text = state.draftText;
    const length = codePointLength(text);
    const editingTarget = state.editingMessage;
    const hasEditingAttachment = Boolean(editingTarget?.attachment);

    if (!text.trim() && !hasEditingAttachment) {
      setComposerError('Ошибка (message_empty): Введите текст сообщения');
      inputEl?.focus();
      return;
    }

    if (length > MAX_MESSAGE_LENGTH) {
      setComposerError('Ошибка (text_too_long): Длина сообщения не должна превышать 2000 символов');
      inputEl?.focus();
      return;
    }

    const chatId = state.activeChat.id;
    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;
    const entities = normalizeEntities(state.draftEntities, text);

    state.sending = true;
    setComposerError('');
    if (sendBtnEl) {
      sendBtnEl.disabled = true;
      sendBtnEl.textContent = editingTarget ? 'СОХРАНЕНИЕ...' : 'ОТПРАВКА...';
    }

    try {
      if (editingTarget) {
        const updated = await api.patch(`/messages/${encodeURIComponent(editingTarget.id)}`, {
          text: text.length > 0 ? text : null,
          entities,
        });

        if (
          !state.isActive ||
          chatToken !== state.chatEpoch ||
          sessEpoch !== state.sessionEpoch ||
          state.activeChat?.id !== chatId
        ) {
          return;
        }

        state.editingMessage = null;
        resetComposerDraft();
        toggleEmojiPanel(false);
        updateComposerBanner();
        replaceMessageInDom(updated);

        const nextPreview = buildReplyTextPreview(updated);
        for (const candidate of [...state.messages]) {
          if (
            candidate?.reply_to &&
            !candidate.reply_to.deleted &&
            candidate.reply_to.message_id === updated.id
          ) {
            replaceMessageInDom({
              ...candidate,
              reply_to: { ...candidate.reply_to, text_preview: nextPreview },
            });
          }
        }
      } else {
        const replyToId = state.replyTo ? state.replyTo.id : null;
        const created = await api.post(`/chats/${encodeURIComponent(chatId)}/messages`, {
          text,
          entities,
          reply_to_id: replyToId,
        });

        if (
          !state.isActive ||
          chatToken !== state.chatEpoch ||
          sessEpoch !== state.sessionEpoch ||
          state.activeChat?.id !== chatId
        ) {
          return;
        }

        state.replyTo = null;
        resetComposerDraft();
        toggleEmojiPanel(false);
        updateComposerBanner();
        appendMessageToDom(created);
        scrollToBottom();
      }
    } catch (err) {
      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }

      const fallback = editingTarget
        ? 'Не удалось отредактировать сообщение'
        : 'Не удалось отправить сообщение';
      setComposerError(mapValidationSendError(err, fallback));
    } finally {
      state.sending = false;
      if (sendBtnEl) {
        sendBtnEl.disabled = false;
        sendBtnEl.textContent = state.editingMessage ? 'СОХРАНИТЬ' : 'ОТПРАВИТЬ';
      }
    }
  }

  /* ==========================================================================
     Event Listeners
     ========================================================================== */

  renderEmojiGrid();

  if (messagesEl) {
    messagesEl.addEventListener('scroll', () => {
      if (state.contextMenuMessageId) {
        closeContextMenu();
      }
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

  if (btnCancelComposerMode) {
    btnCancelComposerMode.addEventListener('click', () => {
      cancelComposerMode();
      inputEl?.focus();
    });
  }

  if (ctxReplyBtn) {
    ctxReplyBtn.addEventListener('click', () => {
      const msg = state.contextMenuMessageId ? state.messageMap.get(state.contextMenuMessageId) : null;
      closeContextMenu();
      if (msg) startReply(msg);
    });
  }

  if (ctxEditBtn) {
    ctxEditBtn.addEventListener('click', () => {
      const msg = state.contextMenuMessageId ? state.messageMap.get(state.contextMenuMessageId) : null;
      closeContextMenu();
      if (msg) startEdit(msg);
    });
  }

  if (ctxDeleteMeBtn) {
    ctxDeleteMeBtn.addEventListener('click', () => {
      const msg = state.contextMenuMessageId ? state.messageMap.get(state.contextMenuMessageId) : null;
      closeContextMenu();
      if (msg) handleDeleteMessage(msg, 'me');
    });
  }

  if (ctxDeleteAllBtn) {
    ctxDeleteAllBtn.addEventListener('click', () => {
      const msg = state.contextMenuMessageId ? state.messageMap.get(state.contextMenuMessageId) : null;
      closeContextMenu();
      if (msg) handleDeleteMessage(msg, 'all');
    });
  }

  if (composerFormEl) {
    composerFormEl.addEventListener('submit', handleSendSubmit);
  }

  if (inputEl) {
    inputEl.addEventListener('input', handleInputChange);
    inputEl.addEventListener('click', syncPendingStylesWithCaret);
    inputEl.addEventListener('select', syncPendingStylesWithCaret);
    inputEl.addEventListener('keyup', (e) => {
      if (
        e.key.startsWith('Arrow') ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown'
      ) {
        syncPendingStylesWithCaret();
      }
    });
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
        e.preventDefault();
        handleSendSubmit();
      }
    });
  }

  for (const btn of formatButtons) {
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    btn.addEventListener('click', () => {
      if (btn.dataset.style) {
        handleToggleStyle(btn.dataset.style);
      }
    });
  }

  if (btnEmojiToggle) {
    btnEmojiToggle.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    btnEmojiToggle.addEventListener('click', () => {
      toggleEmojiPanel();
    });
  }

  if (btnCloseEmojiPanel) {
    btnCloseEmojiPanel.addEventListener('click', () => {
      toggleEmojiPanel(false);
    });
  }

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (state.contextMenuMessageId && contextMenuEl && !contextMenuEl.contains(target)) {
      closeContextMenu();
    }
    if (
      state.emojiPanelOpen &&
      emojiPanelEl &&
      !emojiPanelEl.contains(target) &&
      btnEmojiToggle &&
      !btnEmojiToggle.contains(target)
    ) {
      toggleEmojiPanel(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.contextMenuMessageId) {
        closeContextMenu();
        return;
      }
      if (state.emojiPanelOpen) {
        toggleEmojiPanel(false);
        return;
      }
      if (state.editingMessage || state.replyTo) {
        cancelComposerMode();
      }
    }
  });

  window.addEventListener('resize', () => {
    if (state.contextMenuMessageId) {
      closeContextMenu();
    }
  });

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
    state.replyTo = null;
    state.editingMessage = null;
    closeContextMenu();
    toggleEmojiPanel(false);
    resetComposerDraft();
    updateComposerBanner();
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
    state.replyTo = null;
    state.editingMessage = null;
    closeContextMenu();
    toggleEmojiPanel(false);
    resetComposerDraft();
    updateComposerBanner();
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
