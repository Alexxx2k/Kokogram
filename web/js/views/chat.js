/**
 * Kokogram Chat Window Controller (HLD §1.5, §4.2, §4.3, §6; FS F_Chat_2–5, 9, 13–16, 19, 22–23; F_Group_24)
 *
 * Manages:
 *  - Message history loading (GET /chats/{chat_id}/messages?limit=30), newest->oldest reversed to oldest->newest.
 *  - Cursor pagination on scroll up (before=<next_cursor>) with scroll position preservation.
 *  - Group member username resolution (GET /chats/{chat_id}/members + GET /users/{user_id} fallback).
 *  - Marking chat as read (POST /chats/{chat_id}/read) and rendering ✓ / ✓✓ delivery/read statuses.
 *  - Message composer: 2000 code-point counter, B/I/S formatting toolbar, emoji panel & text sending.
 *  - Message context menu: reply quotes, 24h editing, delete (scope=me/all).
 *  - File & image attachments: multipart upload (<= 50 MiB), previews, downloads & signed URL refresh.
 *  - GIF panel: trending (GET /gifs/trending), search (GET /gifs/search?q=, <= 20 chars) & send.
 *  - Block banner for personal chats (F_Block_2, F_Block_3, HLD §6 p. 42), GET /blocks/status/{user_id} & 403 blocked handling.
 *  - Real-time WebSocket message_created/edited/deleted/read events (F_Chat_21, NF_Perf_5, HLD §4.4).
 */

import { ApiError, api } from '../api.js';
import { wsClient } from '../ws.js';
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
  removeStyle,
  renderFormattedText,
  sliceByCodePoints,
  toggleStyle,
  utf16ToCodePointOffset,
} from '../formatting.js';
import { formatApiError } from '../utils.js';

const HISTORY_PAGE_LIMIT = 30;
const SCROLL_TOP_THRESHOLD_PX = 48;
const SCROLL_BOTTOM_THRESHOLD_PX = 96;
const MAX_COMPOSER_HEIGHT_PX = 128;
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const REPLY_PREVIEW_LIMIT = 50;
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 52 428 800 bytes (NF_Units_1)
const MAX_GIF_QUERY_LENGTH = 20;
const GIF_SEARCH_DEBOUNCE_MS = 300;
const BLOCK_STATUS_FOCUS_THROTTLE_MS = 1500;

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(2).replace(/\.?0+$/, '')} МБ`;
}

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

  // Composer, Banner, Files, Emoji, GIF & Context Menu (Steps 2-5)
  const composerFormEl = document.getElementById('chat-composer');
  const composerBannerEl = document.getElementById('chat-composer-banner');
  const composerBannerTitleEl = document.getElementById('chat-composer-banner-title');
  const composerBannerPreviewEl = document.getElementById('chat-composer-banner-preview');
  const btnCancelComposerMode = document.getElementById('btn-cancel-composer-mode');
  const fileChipEl = document.getElementById('chat-file-chip');
  const fileChipIconEl = document.getElementById('chat-file-chip-icon');
  const fileChipNameEl = document.getElementById('chat-file-chip-name');
  const fileChipSizeEl = document.getElementById('chat-file-chip-size');
  const btnRemoveFile = document.getElementById('btn-remove-chat-file');
  const fileInputEl = document.getElementById('chat-file-input');
  const btnFileAttach = document.getElementById('btn-chat-file');
  const composerErrorEl = document.getElementById('chat-composer-error');
  const formatPreviewEl = document.getElementById('chat-format-preview');
  const charCounterEl = document.getElementById('chat-char-counter');
  const formatButtons = Array.from(document.querySelectorAll('.chat-format-btn[data-style]'));
  const btnEmojiToggle = document.getElementById('btn-chat-emoji');
  const emojiPanelEl = document.getElementById('chat-emoji-panel');
  const btnCloseEmojiPanel = document.getElementById('btn-close-emoji-panel');
  const emojiGridEl = document.getElementById('chat-emoji-grid');
  const btnGifToggle = document.getElementById('btn-chat-gif');
  const gifPanelEl = document.getElementById('chat-gif-panel');
  const btnCloseGifPanel = document.getElementById('btn-close-gif-panel');
  const inputGifSearchEl = document.getElementById('input-gif-search');
  const gifCounterEl = document.getElementById('chat-gif-counter');
  const gifStateEl = document.getElementById('chat-gif-state');
  const gifGridEl = document.getElementById('chat-gif-grid');
  const inputEl = document.getElementById('chat-input');
  const sendBtnEl = document.getElementById('btn-chat-send');
  const blockBannerEl = document.getElementById('chat-block-banner');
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
    pendingMessageRefreshes: new Map(),
    draftText: '',
    draftEntities: [],
    pendingStyles: new Set(),
    pendingStylesCursor: null,
    emojiPanelOpen: false,
    gifPanelOpen: false,
    gifQuery: '',
    gifItems: [],
    gifLoading: false,
    gifError: null,
    gifSending: false,
    gifRequestEpoch: 0,
    gifDebounceTimer: null,
    sending: false,
    replyTo: null,
    editingMessage: null,
    selectedFile: null,
    contextMenuMessageId: null,
    highlightTimer: null,
    blockedIds: new Set(),
    peerBlockedChatIds: new Set(),
    blockSyncVersion: 0,
    pendingBlockCheckKey: null,
    lastBlockCheckChatId: null,
    lastBlockCheckAt: 0,
    wsUnsubscribers: [],
    pendingCreatedQueue: [],
    pendingEditedMap: new Map(),
    pendingDeletedIds: new Set(),
    pendingReadAtMs: null,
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

    if (msg.attachment) {
      if (msg.attachment.kind === 'file') {
        bubble.appendChild(createFileAttachmentElement(msg));
      } else if (msg.attachment.kind === 'gif') {
        bubble.appendChild(createGifAttachmentElement(msg));
      }
    }

    if (typeof msg.text === 'string' && msg.text.length > 0) {
      const textEl = document.createElement('div');
      textEl.className = 'message-text';
      textEl.appendChild(renderFormattedText(msg.text, msg.entities || []));
      bubble.appendChild(textEl);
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

  function isNearBottom() {
    if (!messagesEl) return true;
    const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    return distance <= SCROLL_BOTTOM_THRESHOLD_PX;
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

  function markMessageRowReadInDom(messageId) {
    const row = findMessageRow(messageId);
    if (!row) return;
    const statusEl = row.querySelector('.message-status');
    if (!statusEl) return;
    statusEl.className = 'message-status is-read';
    statusEl.textContent = '✓✓';
    statusEl.title = 'Прочитано';
    statusEl.setAttribute('aria-label', 'Прочитано');
  }

  function updateReplyQuotesForEditedMessage(updatedMsg) {
    if (!updatedMsg?.id) return;
    const nextPreview = buildReplyTextPreview(updatedMsg);
    for (const candidate of [...state.messages]) {
      if (
        candidate?.reply_to &&
        !candidate.reply_to.deleted &&
        candidate.reply_to.message_id === updatedMsg.id
      ) {
        replaceMessageInDom({
          ...candidate,
          reply_to: { ...candidate.reply_to, text_preview: nextPreview },
        });
      }
    }
  }

  function clearComposerReferencesToMessage(messageId) {
    if (!messageId) return;
    if (state.contextMenuMessageId === messageId) {
      closeContextMenu();
    }
    if (state.editingMessage?.id === messageId) {
      state.editingMessage = null;
      resetComposerDraft();
      updateComposerBanner();
      syncAttachmentControlsForMode();
    }
    if (state.replyTo?.id === messageId) {
      state.replyTo = null;
      updateComposerBanner();
    }
  }

  function applyDeletedMessageForAll(messageId) {
    if (!messageId) return;
    if (state.messageMap.has(messageId)) {
      removeMessageFromDom(messageId);
    }
    for (const candidate of [...state.messages]) {
      if (
        candidate?.reply_to &&
        !candidate.reply_to.deleted &&
        candidate.reply_to.message_id === messageId
      ) {
        replaceMessageInDom({ ...candidate, reply_to: { deleted: true } });
      }
    }
    clearComposerReferencesToMessage(messageId);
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

  function syncAttachmentControlsForMode() {
    const isEditing = Boolean(state.editingMessage);
    if (btnFileAttach) {
      btnFileAttach.disabled = isEditing;
    }
    if (btnGifToggle) {
      btnGifToggle.disabled = isEditing;
    }
  }

  function isChatBlocked(chat = state.activeChat) {
    if (!chat || chat.type !== 'personal') return false;
    const peerId = chat.peer?.id;
    if (peerId && state.blockedIds.has(peerId)) {
      return true;
    }
    return state.peerBlockedChatIds.has(chat.id);
  }

  function isBlockedApiError(err) {
    return err instanceof ApiError && err.code === 'blocked';
  }

  function updateBlockBanner() {
    const blocked = Boolean(state.activeChat) && isChatBlocked(state.activeChat);
    if (composerFormEl) {
      composerFormEl.classList.toggle('is-hidden', blocked);
      composerFormEl.setAttribute('aria-hidden', blocked ? 'true' : 'false');
    }
    if (blockBannerEl) {
      blockBannerEl.classList.toggle('is-visible', blocked);
      blockBannerEl.setAttribute('aria-hidden', blocked ? 'false' : 'true');
    }
    if (messagesListEl) {
      messagesListEl.classList.toggle('is-chat-blocked', blocked);
    }

    if (blocked) {
      closeContextMenu();
      toggleEmojiPanel(false);
      toggleGifPanel(false);
      if (state.selectedFile) {
        clearFileSelection();
      }
      if (state.editingMessage || state.replyTo) {
        cancelComposerMode();
      }
      setComposerError('');
    }
  }

  function handleBlockedSendFailure(chatId) {
    if (chatId) {
      state.peerBlockedChatIds.add(chatId);
    }
    if (state.activeChat?.id === chatId) {
      updateBlockBanner();
    }
    notifyError('Сообщения заблокированы: установлена блокировка');
  }

  async function refreshPersonalChatBlockStatus(
    chat,
    chatToken = state.chatEpoch,
    sessEpoch = state.sessionEpoch,
    { force = false } = {},
  ) {
    if (!state.isActive || !chat || chat.type !== 'personal' || !chat.peer?.id) {
      return;
    }

    const chatId = chat.id;
    const peerId = chat.peer.id;
    const syncVer = state.blockSyncVersion;
    const checkKey = `${sessEpoch}:${chatToken}:${syncVer}:${chatId}`;
    if (state.pendingBlockCheckKey === checkKey) {
      return;
    }

    const now = Date.now();
    if (
      !force &&
      state.lastBlockCheckChatId === chatId &&
      now - state.lastBlockCheckAt < BLOCK_STATUS_FOCUS_THROTTLE_MS
    ) {
      return;
    }

    state.pendingBlockCheckKey = checkKey;
    state.lastBlockCheckChatId = chatId;
    state.lastBlockCheckAt = now;

    try {
      const payload = await api.get(`/blocks/status/${encodeURIComponent(peerId)}`);
      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId ||
        syncVer !== state.blockSyncVersion
      ) {
        return;
      }

      if (payload?.blocked) {
        state.peerBlockedChatIds.add(chatId);
      } else {
        state.peerBlockedChatIds.delete(chatId);
      }
      updateBlockBanner();
    } catch {
      // Fallback gracefully to local blockedIds and 403 blocked on send
    } finally {
      if (state.pendingBlockCheckKey === checkKey) {
        state.pendingBlockCheckKey = null;
      }
    }
  }

  function renderFileChip() {
    if (!fileChipEl) return;
    const file = state.selectedFile;
    if (!file) {
      fileChipEl.classList.remove('is-visible');
      if (fileChipNameEl) fileChipNameEl.textContent = '';
      if (fileChipSizeEl) fileChipSizeEl.textContent = '';
      return;
    }

    const isImg = typeof file.type === 'string' && file.type.startsWith('image/');
    if (fileChipIconEl) fileChipIconEl.textContent = isImg ? '🖼️' : '📎';
    if (fileChipNameEl) fileChipNameEl.textContent = file.name || 'file';
    if (fileChipSizeEl) fileChipSizeEl.textContent = formatFileSize(file.size);
    fileChipEl.classList.add('is-visible');
  }

  function clearFileSelection() {
    state.selectedFile = null;
    if (fileInputEl) {
      fileInputEl.value = '';
    }
    renderFileChip();
  }

  function createFileAttachmentElement(msg) {
    const att = msg.attachment;
    const wrapper = document.createElement('div');
    wrapper.className = 'message-attachment';

    const fileName = att.file_name || 'file';
    const isImg = Boolean(
      att.preview_url || (typeof att.mime_type === 'string' && att.mime_type.startsWith('image/')),
    );

    const downloadLink = document.createElement('a');
    downloadLink.className = 'btn btn-cyan btn-sm message-file-download';
    downloadLink.href = att.url || '#';
    downloadLink.download = fileName;
    downloadLink.textContent = '⬇ Скачать';
    downloadLink.addEventListener('click', (e) => {
      e.preventDefault();
      handleDownloadAttachment(msg.id, downloadLink);
    });

    if (att.preview_url) {
      const imageWrap = document.createElement('div');
      imageWrap.className = 'message-image-wrap';

      const img = document.createElement('img');
      img.className = 'message-image-preview';
      img.src = att.preview_url;
      img.alt = fileName;
      img.loading = 'lazy';
      img.title = `Скачать ${fileName}`;
      img.addEventListener('click', () => handleDownloadAttachment(msg.id, downloadLink));

      const showImageFallback = () => {
        if (!img.isConnected || img.parentNode !== imageWrap) return;
        imageWrap.textContent = '';
        const fallbackEl = document.createElement('div');
        fallbackEl.className = 'message-image-fallback';
        fallbackEl.textContent = 'Превью недоступно';
        imageWrap.appendChild(fallbackEl);
      };

      let refreshedOnce = false;
      let refreshing = false;
      img.addEventListener('error', async () => {
        if (refreshing || !state.isActive) return;
        if (refreshedOnce) {
          showImageFallback();
          return;
        }
        refreshedOnce = true;
        refreshing = true;
        try {
          const fresh = await refreshMessageUrls(msg.id);
          if (fresh?.attachment?.preview_url && img.isConnected) {
            if (fresh.attachment.url) {
              downloadLink.href = fresh.attachment.url;
            }
            img.src = fresh.attachment.preview_url;
            return;
          }
          showImageFallback();
        } finally {
          refreshing = false;
        }
      });

      imageWrap.appendChild(img);
      wrapper.appendChild(imageWrap);
    }

    const card = document.createElement('div');
    card.className = 'message-file-card';

    const main = document.createElement('div');
    main.className = 'message-file-main';

    const icon = document.createElement('span');
    icon.className = 'message-file-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = isImg ? '🖼️' : '📄';

    const info = document.createElement('div');
    info.className = 'message-file-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'message-file-name';
    nameEl.textContent = fileName;
    nameEl.title = fileName;

    const metaEl = document.createElement('div');
    metaEl.className = 'message-file-meta';
    metaEl.textContent = formatFileSize(att.size_bytes) || att.mime_type || 'Файл';

    info.appendChild(nameEl);
    info.appendChild(metaEl);
    main.appendChild(icon);
    main.appendChild(info);
    card.appendChild(main);
    card.appendChild(downloadLink);
    wrapper.appendChild(card);

    return wrapper;
  }

  function createGifAttachmentElement(msg) {
    const att = msg.attachment;
    const wrap = document.createElement('div');
    wrap.className = 'message-gif-wrap';

    if (att?.url) {
      const img = document.createElement('img');
      img.className = 'message-gif-img';
      img.src = att.url;
      img.alt = 'GIF-анимация';
      img.loading = 'lazy';
      img.addEventListener(
        'error',
        () => {
          if (img.parentNode === wrap) {
            wrap.textContent = '';
            const fallback = document.createElement('div');
            fallback.className = 'message-gif-fallback';
            fallback.textContent = 'GIF ANIMATION (Giphy)';
            wrap.appendChild(fallback);
          }
        },
        { once: true },
      );
      wrap.appendChild(img);
    } else {
      const fallback = document.createElement('div');
      fallback.className = 'message-gif-fallback';
      fallback.textContent = 'GIF ANIMATION (Giphy)';
      wrap.appendChild(fallback);
    }

    return wrap;
  }

  function cancelComposerMode() {
    if (state.editingMessage) {
      state.editingMessage = null;
      resetComposerDraft();
    } else if (state.replyTo) {
      state.replyTo = null;
    }
    updateComposerBanner();
    syncAttachmentControlsForMode();
  }

  function startReply(msg) {
    if (!msg?.id || isChatBlocked()) return;
    if (state.editingMessage) {
      state.editingMessage = null;
      resetComposerDraft();
    }
    state.replyTo = msg;
    setComposerError('');
    updateComposerBanner();
    syncAttachmentControlsForMode();
    inputEl?.focus();
  }

  function startEdit(msg) {
    if (!msg?.id || isChatBlocked()) return;
    state.replyTo = null;
    state.editingMessage = msg;
    clearFileSelection();
    toggleGifPanel(false);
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
    syncAttachmentControlsForMode();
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
    const blocked = isChatBlocked();
    if (blocked && !isOwn) {
      closeContextMenu();
      return;
    }

    const canEdit = isOwn && isWithinEditWindow(msg);

    state.contextMenuMessageId = msg.id;

    if (ctxReplyBtn) ctxReplyBtn.hidden = blocked;
    if (ctxEditBtn) ctxEditBtn.hidden = blocked || !canEdit;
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
    if (next && isChatBlocked()) {
      return;
    }
    if (next && state.gifPanelOpen) {
      toggleGifPanel(false);
    }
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

  function updateGifCounter() {
    if (!gifCounterEl) return;
    const len = codePointLength(state.gifQuery);
    gifCounterEl.textContent = `${len} / ${MAX_GIF_QUERY_LENGTH}`;
    gifCounterEl.classList.toggle('is-limit', len === MAX_GIF_QUERY_LENGTH);
    gifCounterEl.classList.toggle('is-over', len > MAX_GIF_QUERY_LENGTH);
  }

  function renderGifPanel() {
    if (gifStateEl) {
      gifStateEl.textContent = '';
      gifStateEl.classList.remove('is-visible', 'is-error');

      if (state.gifLoading) {
        gifStateEl.textContent = 'Загрузка GIF...';
        gifStateEl.classList.add('is-visible');
      } else if (state.gifError) {
        gifStateEl.classList.add('is-visible', 'is-error');
        const msgSpan = document.createElement('span');
        msgSpan.textContent = state.gifError;
        gifStateEl.appendChild(msgSpan);

        if (codePointLength(state.gifQuery) <= MAX_GIF_QUERY_LENGTH) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'chat-history-btn';
          retryBtn.textContent = 'Повторить';
          retryBtn.addEventListener('click', () => fetchGifList(state.gifQuery));
          gifStateEl.appendChild(retryBtn);
        }
      } else if (state.gifItems.length === 0) {
        gifStateEl.textContent = 'Ничего не найдено';
        gifStateEl.classList.add('is-visible');
      }
    }

    if (gifGridEl) {
      gifGridEl.textContent = '';
      if (!state.gifLoading && !state.gifError && state.gifItems.length > 0) {
        const fragment = document.createDocumentFragment();
        for (const gif of state.gifItems) {
          const itemBtn = document.createElement('button');
          itemBtn.type = 'button';
          itemBtn.className = 'chat-gif-item';
          itemBtn.disabled = state.gifSending;
          itemBtn.title = gif?.id ? `Отправить GIF (${gif.id})` : 'Отправить GIF';
          itemBtn.setAttribute('aria-label', itemBtn.title);

          const previewSrc = gif?.preview_url || gif?.url;
          if (previewSrc) {
            const img = document.createElement('img');
            img.className = 'chat-gif-thumb';
            img.src = previewSrc;
            img.alt = gif?.id ? `GIF ${gif.id}` : 'GIF';
            img.loading = 'lazy';
            img.addEventListener(
              'error',
              () => {
                if (img.parentNode === itemBtn) {
                  itemBtn.textContent = '';
                  const fb = document.createElement('span');
                  fb.className = 'chat-gif-fallback';
                  fb.textContent = gif?.id ? `GIF #${gif.id}` : 'GIF';
                  itemBtn.appendChild(fb);
                }
              },
              { once: true },
            );
            itemBtn.appendChild(img);
          } else {
            const fb = document.createElement('span');
            fb.className = 'chat-gif-fallback';
            fb.textContent = gif?.id ? `GIF #${gif.id}` : 'GIF';
            itemBtn.appendChild(fb);
          }

          itemBtn.addEventListener('click', () => handleGifPick(gif));
          fragment.appendChild(itemBtn);
        }
        gifGridEl.appendChild(fragment);
      }
    }
  }

  function resetGifPanelState() {
    if (state.gifDebounceTimer) {
      clearTimeout(state.gifDebounceTimer);
      state.gifDebounceTimer = null;
    }
    state.gifRequestEpoch += 1;
    state.gifPanelOpen = false;
    state.gifQuery = '';
    state.gifItems = [];
    state.gifLoading = false;
    state.gifError = null;
    state.gifSending = false;
    if (inputGifSearchEl) {
      inputGifSearchEl.value = '';
    }
    if (gifPanelEl) {
      gifPanelEl.classList.remove('is-open');
      gifPanelEl.setAttribute('aria-hidden', 'true');
    }
    if (btnGifToggle) {
      btnGifToggle.classList.remove('is-active');
      btnGifToggle.setAttribute('aria-expanded', 'false');
    }
    updateGifCounter();
    renderGifPanel();
  }

  function toggleGifPanel(forceOpen) {
    const next = typeof forceOpen === 'boolean' ? forceOpen : !state.gifPanelOpen;
    if (next && (state.editingMessage || isChatBlocked())) {
      return;
    }

    if (next) {
      if (state.emojiPanelOpen) {
        toggleEmojiPanel(false);
      }
      closeContextMenu();
      state.gifPanelOpen = true;
      state.gifQuery = '';
      state.gifItems = [];
      state.gifError = null;
      if (inputGifSearchEl) {
        inputGifSearchEl.value = '';
      }
      updateGifCounter();
      if (gifPanelEl) {
        gifPanelEl.classList.add('is-open');
        gifPanelEl.setAttribute('aria-hidden', 'false');
      }
      if (btnGifToggle) {
        btnGifToggle.classList.add('is-active');
        btnGifToggle.setAttribute('aria-expanded', 'true');
      }
      fetchGifList('');
      inputGifSearchEl?.focus();
    } else {
      resetGifPanelState();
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

  function applyPendingStylesToRange(text, entities, startOffset, endOffset) {
    let nextEntities = entities;
    for (const style of ENTITY_TYPES) {
      nextEntities = state.pendingStyles.has(style)
        ? applyStyle(text, nextEntities, startOffset, endOffset, style)
        : removeStyle(text, nextEntities, startOffset, endOffset, style);
    }
    return nextEntities;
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

    if (state.pendingStylesCursor !== null) {
      const range = computeInsertedCodePointRange(state.draftText, nextText, caretCp);
      if (range) {
        nextEntities = applyPendingStylesToRange(nextText, nextEntities, range[0], range[1]);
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
    if (state.pendingStylesCursor !== null && state.pendingStylesCursor === startCp) {
      const insertedLen = codePointLength(emoji);
      nextEntities = applyPendingStylesToRange(
        res.text,
        nextEntities,
        startCp,
        startCp + insertedLen,
      );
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
    state.pendingCreatedQueue = [];
    state.pendingEditedMap.clear();
    state.pendingDeletedIds.clear();
    state.pendingReadAtMs = null;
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

    if (chat.type === 'personal' && chat.peer?.id) {
      refreshPersonalChatBlockStatus(chat, chatToken, sessEpoch, { force: true });
    }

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
      state.pendingCreatedQueue = [];
      state.pendingEditedMap.clear();
      state.pendingDeletedIds.clear();
      state.pendingReadAtMs = null;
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
      if (
        msg?.id &&
        !state.pendingDeletedIds.has(msg.id) &&
        !state.messageMap.has(msg.id)
      ) {
        state.messageMap.set(msg.id, msg);
        state.messages.push(msg);
      }
    }

    for (const queued of state.pendingCreatedQueue) {
      if (
        queued?.id &&
        !state.pendingDeletedIds.has(queued.id) &&
        !state.messageMap.has(queued.id)
      ) {
        state.messageMap.set(queued.id, queued);
        state.messages.push(queued);
      }
    }

    for (const [editedId, editedMsg] of state.pendingEditedMap.entries()) {
      if (state.pendingDeletedIds.has(editedId)) continue;
      const existing = state.messageMap.get(editedId);
      if (existing) {
        const merged = mergeEditedMessagePreservingRead(existing, editedMsg);
        state.messageMap.set(editedId, merged);
        const idx = state.messages.findIndex((m) => m.id === editedId);
        if (idx >= 0) {
          state.messages[idx] = merged;
        }
      }
      const nextPreview = buildReplyTextPreview(editedMsg);
      for (let i = 0; i < state.messages.length; i += 1) {
        const candidate = state.messages[i];
        if (
          candidate?.reply_to &&
          !candidate.reply_to.deleted &&
          candidate.reply_to.message_id === editedId
        ) {
          const updatedCandidate = {
            ...candidate,
            reply_to: { ...candidate.reply_to, text_preview: nextPreview },
          };
          state.messages[i] = updatedCandidate;
          state.messageMap.set(updatedCandidate.id, updatedCandidate);
        }
      }
    }

    if (state.pendingReadAtMs !== null && state.currentUser) {
      for (const msg of state.messages) {
        if (msg.sender_id === state.currentUser.id && msg.status !== 'read') {
          const createdMs = Date.parse(msg.created_at);
          if (!Number.isNaN(createdMs) && createdMs <= state.pendingReadAtMs) {
            msg.status = 'read';
          }
        }
      }
    }

    state.pendingCreatedQueue = [];
    state.pendingEditedMap.clear();
    state.pendingDeletedIds.clear();
    state.pendingReadAtMs = null;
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

      if (scope === 'all') {
        applyDeletedMessageForAll(msg.id);
      } else {
        removeMessageFromDom(msg.id);
        clearComposerReferencesToMessage(msg.id);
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

  async function refreshMessageUrls(messageId) {
    if (!messageId || !state.isActive) return null;
    if (state.pendingMessageRefreshes.has(messageId)) {
      return state.pendingMessageRefreshes.get(messageId);
    }

    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;

    const task = (async () => {
      try {
        const fresh = await api.get(`/messages/${encodeURIComponent(messageId)}`);
        if (!state.isActive || sessEpoch !== state.sessionEpoch || chatToken !== state.chatEpoch) {
          return null;
        }
        state.messageMap.set(fresh.id, fresh);
        const idx = state.messages.findIndex((m) => m.id === fresh.id);
        if (idx >= 0) {
          state.messages[idx] = fresh;
        }
        return fresh;
      } catch {
        return null;
      } finally {
        state.pendingMessageRefreshes.delete(messageId);
      }
    })();

    state.pendingMessageRefreshes.set(messageId, task);
    return task;
  }

  async function handleDownloadAttachment(messageId, linkEl) {
    if (!messageId || !state.isActive) return;

    let currentMsg = state.messageMap.get(messageId);
    let url = currentMsg?.attachment?.url;
    const fileName = currentMsg?.attachment?.file_name || 'attachment';

    if (linkEl) linkEl.classList.add('is-loading');

    try {
      if (!url) {
        currentMsg = await refreshMessageUrls(messageId);
        url = currentMsg?.attachment?.url;
      }
      if (!url) {
        notifyError('Не удалось получить ссылку на скачивание файла');
        return;
      }

      let resp = await fetch(url);
      if (resp.status === 401) {
        const fresh = await refreshMessageUrls(messageId);
        const freshUrl = fresh?.attachment?.url;
        if (freshUrl) {
          if (linkEl && linkEl.isConnected) {
            linkEl.href = freshUrl;
          }
          resp = await fetch(freshUrl);
        }
      }

      if (!resp.ok) {
        let errorPayload = null;
        const ct = resp.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          try {
            errorPayload = await resp.json();
          } catch {
            errorPayload = null;
          }
        }
        const err = new ApiError(resp.status, errorPayload);
        notifyError(formatApiError(err, 'Не удалось скачать файл'));
        return;
      }

      const blob = await resp.blob();
      const objectUrl = URL.createObjectURL(blob);
      const tempAnchor = document.createElement('a');
      tempAnchor.href = objectUrl;
      tempAnchor.download = currentMsg?.attachment?.file_name || fileName;
      document.body.appendChild(tempAnchor);
      tempAnchor.click();
      tempAnchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
      notifyError('Ошибка соединения при скачивании файла');
    } finally {
      if (linkEl) linkEl.classList.remove('is-loading');
    }
  }

  function mapValidationSendError(err, fallback) {
    if (err instanceof ApiError) {
      if (err.code === 'blocked') {
        return 'Ошибка (blocked): Сообщения заблокированы: установлена блокировка';
      }
      if (err.status === 413 || err.code === 'file_too_large') {
        return 'Ошибка (file_too_large): Размер файла превышает 50 МБ (52 428 800 байт)';
      }
      if (err.code === 'gif_unavailable') {
        return 'Ошибка (gif_unavailable): Сервис GIF временно недоступен';
      }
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
        if (reasons.includes('gif_invalid')) {
          return 'Ошибка (gif_invalid): Некорректный или недопустимый адрес GIF';
        }
        if (reasons.includes('query_too_long')) {
          return 'Ошибка (query_too_long): Запрос не должен превышать 20 символов';
        }
      }
    }
    return formatApiError(err, fallback);
  }

  async function fetchGifList(rawQuery) {
    if (!state.isActive || !state.gifPanelOpen) return;

    const queryText = typeof rawQuery === 'string' ? rawQuery : '';
    state.gifRequestEpoch += 1;
    const reqToken = state.gifRequestEpoch;
    const sessEpoch = state.sessionEpoch;

    if (codePointLength(queryText) > MAX_GIF_QUERY_LENGTH) {
      state.gifLoading = false;
      state.gifItems = [];
      state.gifError = 'Ошибка (query_too_long): Поисковый запрос не должен превышать 20 символов';
      renderGifPanel();
      return;
    }

    const trimmed = queryText.trim();
    const endpoint = trimmed ? `/gifs/search?q=${encodeURIComponent(trimmed)}` : '/gifs/trending';

    state.gifLoading = true;
    state.gifError = null;
    renderGifPanel();

    try {
      const payload = await api.get(endpoint);
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        reqToken !== state.gifRequestEpoch ||
        !state.gifPanelOpen
      ) {
        return;
      }

      state.gifLoading = false;
      state.gifItems = Array.isArray(payload?.items) ? payload.items : [];
      renderGifPanel();
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        reqToken !== state.gifRequestEpoch ||
        !state.gifPanelOpen
      ) {
        return;
      }

      state.gifLoading = false;
      state.gifItems = [];
      if (err instanceof ApiError && (err.code === 'gif_unavailable' || err.status === 503)) {
        state.gifError = 'Ошибка (gif_unavailable): Сервис GIF временно недоступен';
      } else {
        state.gifError = mapValidationSendError(err, 'Не удалось загрузить GIF');
      }
      renderGifPanel();
    }
  }

  async function handleGifPick(gif) {
    if (
      !state.isActive ||
      !state.activeChat ||
      !gif?.url ||
      state.sending ||
      state.gifSending ||
      state.editingMessage ||
      isChatBlocked()
    ) {
      return;
    }

    const chatId = state.activeChat.id;
    const chatToken = state.chatEpoch;
    const sessEpoch = state.sessionEpoch;
    const replyToId = state.replyTo ? state.replyTo.id : null;

    state.gifSending = true;
    state.gifError = null;
    renderGifPanel();

    try {
      const created = await api.post(`/chats/${encodeURIComponent(chatId)}/messages`, {
        gif_url: gif.url,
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
      state.gifSending = false;
      updateComposerBanner();
      syncAttachmentControlsForMode();
      toggleGifPanel(false);
      appendMessageToDom(created);
      scrollToBottom();
    } catch (err) {
      if (
        !state.isActive ||
        chatToken !== state.chatEpoch ||
        sessEpoch !== state.sessionEpoch ||
        state.activeChat?.id !== chatId
      ) {
        return;
      }

      state.gifSending = false;
      if (isBlockedApiError(err)) {
        handleBlockedSendFailure(chatId);
        return;
      }
      const msg = mapValidationSendError(err, 'Не удалось отправить GIF');
      if (state.gifPanelOpen) {
        state.gifError = msg;
        renderGifPanel();
      } else {
        setComposerError(msg);
      }
    }
  }

  async function handleSendSubmit(e) {
    if (e) e.preventDefault();
    if (!state.isActive || !state.activeChat || state.sending || isChatBlocked()) {
      return;
    }

    const text = state.draftText;
    const length = codePointLength(text);
    const editingTarget = state.editingMessage;
    const hasEditingAttachment = Boolean(editingTarget?.attachment);
    const fileToSend = !editingTarget ? state.selectedFile : null;

    if (!text.trim() && !hasEditingAttachment && !fileToSend) {
      setComposerError('Ошибка (message_empty): Введите текст сообщения или прикрепите файл');
      inputEl?.focus();
      return;
    }

    if (length > MAX_MESSAGE_LENGTH) {
      setComposerError('Ошибка (text_too_long): Длина сообщения не должна превышать 2000 символов');
      inputEl?.focus();
      return;
    }

    if (fileToSend && fileToSend.size > MAX_FILE_BYTES) {
      setComposerError('Ошибка (file_too_large): Размер файла не должен превышать 50 МБ (52 428 800 байт)');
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
        syncAttachmentControlsForMode();
        replaceMessageInDom(updated);
        updateReplyQuotesForEditedMessage(updated);
      } else {
        const replyToId = state.replyTo ? state.replyTo.id : null;
        let created;

        if (fileToSend) {
          const formData = new FormData();
          formData.append('file', fileToSend);
          if (text.trim()) {
            formData.append('text', text);
            if (entities.length > 0) {
              formData.append('entities', JSON.stringify(entities));
            }
          }
          if (replyToId) {
            formData.append('reply_to_id', replyToId);
          }
          created = await api.post(`/chats/${encodeURIComponent(chatId)}/messages`, formData);
        } else {
          created = await api.post(`/chats/${encodeURIComponent(chatId)}/messages`, {
            text,
            entities,
            reply_to_id: replyToId,
          });
        }

        if (
          !state.isActive ||
          chatToken !== state.chatEpoch ||
          sessEpoch !== state.sessionEpoch ||
          state.activeChat?.id !== chatId
        ) {
          return;
        }

        state.replyTo = null;
        clearFileSelection();
        resetComposerDraft();
        toggleEmojiPanel(false);
        updateComposerBanner();
        syncAttachmentControlsForMode();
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

      if (isBlockedApiError(err)) {
        handleBlockedSendFailure(chatId);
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
     WebSocket Event Handlers (HLD §4.4; FS F_Chat_5, F_Chat_21, F_Group_24)
     ========================================================================== */

  function handleWsMessageCreated(payload) {
    if (!state.isActive || !state.activeChat) return;
    const msg = payload?.message;
    if (!msg || typeof msg.id !== 'string' || msg.chat_id !== state.activeChat.id) {
      return;
    }

    const isOwn = Boolean(state.currentUser && msg.sender_id === state.currentUser.id);
    if (!isOwn && state.activeChat.type === 'personal' && state.peerBlockedChatIds.has(msg.chat_id)) {
      state.peerBlockedChatIds.delete(msg.chat_id);
      updateBlockBanner();
    }

    if (state.loadingInitial) {
      state.pendingDeletedIds.delete(msg.id);
      if (!state.pendingCreatedQueue.some((item) => item?.id === msg.id)) {
        state.pendingCreatedQueue.push(msg);
      }
      return;
    }

    if (state.initialError || state.messageMap.has(msg.id)) {
      return;
    }

    const shouldAutoScroll = isOwn || isNearBottom();
    appendMessageToDom(msg);
    if (shouldAutoScroll) {
      scrollToBottom();
    }

    resolveMissingSenders([msg], state.chatEpoch, state.sessionEpoch);
    if (!isOwn) {
      markChatRead(msg.chat_id, state.chatEpoch, state.sessionEpoch);
    }
  }

  function mergeEditedMessagePreservingRead(existing, updated) {
    if (!existing || existing.status !== 'read' || updated.status === 'read') {
      return updated;
    }
    return { ...updated, status: 'read' };
  }

  function handleWsMessageEdited(payload) {
    if (!state.isActive || !state.activeChat) return;
    const msg = payload?.message;
    if (!msg || typeof msg.id !== 'string' || msg.chat_id !== state.activeChat.id) {
      return;
    }

    if (state.loadingInitial) {
      if (!state.pendingDeletedIds.has(msg.id)) {
        const prevQueued = state.pendingEditedMap.get(msg.id);
        state.pendingEditedMap.set(msg.id, mergeEditedMessagePreservingRead(prevQueued, msg));
      }
      return;
    }

    const existing = state.messageMap.get(msg.id);
    if (!existing) {
      return;
    }

    const merged = mergeEditedMessagePreservingRead(existing, msg);

    replaceMessageInDom(merged);
    updateReplyQuotesForEditedMessage(merged);
    resolveMissingSenders([merged], state.chatEpoch, state.sessionEpoch);

    if (state.replyTo?.id === merged.id) {
      state.replyTo = merged;
      updateComposerBanner();
    }
    if (state.editingMessage?.id === merged.id && !state.sending) {
      state.editingMessage = merged;
    }
  }

  function handleWsMessageDeleted(payload) {
    if (!state.isActive || !state.activeChat) return;
    const chatId = payload?.chat_id;
    const messageId = payload?.message_id;
    if (!chatId || !messageId || chatId !== state.activeChat.id) {
      return;
    }

    if (state.loadingInitial) {
      state.pendingDeletedIds.add(messageId);
      state.pendingCreatedQueue = state.pendingCreatedQueue.filter((item) => item?.id !== messageId);
      state.pendingEditedMap.delete(messageId);
      return;
    }

    applyDeletedMessageForAll(messageId);
  }

  function handleWsMessageRead(payload) {
    if (!state.isActive || !state.activeChat || !state.currentUser) return;
    const chatId = payload?.chat_id;
    const readerId = payload?.reader_id;
    const lastReadAt = payload?.last_read_at;
    if (!chatId || chatId !== state.activeChat.id || !readerId || readerId === state.currentUser.id) {
      return;
    }

    const lastReadMs = Date.parse(lastReadAt);
    if (Number.isNaN(lastReadMs)) {
      return;
    }

    if (state.loadingInitial) {
      state.pendingReadAtMs =
        state.pendingReadAtMs === null ? lastReadMs : Math.max(state.pendingReadAtMs, lastReadMs);
      return;
    }

    for (const msg of state.messages) {
      if (msg.sender_id !== state.currentUser.id || msg.status === 'read') {
        continue;
      }
      const createdMs = Date.parse(msg.created_at);
      if (!Number.isNaN(createdMs) && createdMs <= lastReadMs) {
        msg.status = 'read';
        markMessageRowReadInDom(msg.id);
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

  if (btnFileAttach && fileInputEl) {
    btnFileAttach.addEventListener('click', () => {
      if (!state.activeChat || state.editingMessage || isChatBlocked()) return;
      fileInputEl.click();
    });

    fileInputEl.addEventListener('change', () => {
      const file = fileInputEl.files?.[0];
      if (!file) return;

      if (file.size > MAX_FILE_BYTES) {
        clearFileSelection();
        setComposerError(
          'Ошибка (file_too_large): Размер файла не должен превышать 50 МБ (52 428 800 байт)',
        );
        return;
      }

      if (state.editingMessage || isChatBlocked()) {
        clearFileSelection();
        return;
      }

      state.selectedFile = file;
      setComposerError('');
      renderFileChip();
      inputEl?.focus();
    });
  }

  if (btnRemoveFile) {
    btnRemoveFile.addEventListener('click', () => {
      clearFileSelection();
      setComposerError('');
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

  if (btnGifToggle) {
    btnGifToggle.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    btnGifToggle.addEventListener('click', () => {
      toggleGifPanel();
    });
  }

  if (btnCloseGifPanel) {
    btnCloseGifPanel.addEventListener('click', () => {
      toggleGifPanel(false);
    });
  }

  if (inputGifSearchEl) {
    inputGifSearchEl.addEventListener('input', () => {
      state.gifQuery = inputGifSearchEl.value;
      updateGifCounter();
      if (state.gifDebounceTimer) {
        clearTimeout(state.gifDebounceTimer);
        state.gifDebounceTimer = null;
      }
      state.gifDebounceTimer = setTimeout(() => {
        state.gifDebounceTimer = null;
        fetchGifList(state.gifQuery);
      }, GIF_SEARCH_DEBOUNCE_MS);
    });

    inputGifSearchEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (state.gifDebounceTimer) {
          clearTimeout(state.gifDebounceTimer);
          state.gifDebounceTimer = null;
        }
        fetchGifList(state.gifQuery);
      }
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
    if (
      state.gifPanelOpen &&
      gifPanelEl &&
      !gifPanelEl.contains(target) &&
      btnGifToggle &&
      !btnGifToggle.contains(target)
    ) {
      toggleGifPanel(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (document.querySelector('.modal-backdrop.is-open, dialog[open]')) {
        return;
      }
      if (state.contextMenuMessageId) {
        closeContextMenu();
        return;
      }
      if (state.gifPanelOpen) {
        toggleGifPanel(false);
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

  function handleWindowFocusOrVisible() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!state.isActive || state.activeChat?.type !== 'personal') return;
    refreshPersonalChatBlockStatus(state.activeChat, state.chatEpoch, state.sessionEpoch);
  }

  window.addEventListener('focus', handleWindowFocusOrVisible);
  document.addEventListener('visibilitychange', handleWindowFocusOrVisible);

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

  function syncBlockedIds(blockedIds) {
    const nextIds =
      blockedIds instanceof Set
        ? new Set(blockedIds)
        : new Set(Array.isArray(blockedIds) ? blockedIds : []);

    let hasRemoved = false;
    for (const prevId of state.blockedIds) {
      if (!nextIds.has(prevId)) {
        hasRemoved = true;
        break;
      }
    }

    state.blockedIds = nextIds;
    if (hasRemoved) {
      state.blockSyncVersion += 1;
      state.pendingBlockCheckKey = null;
      state.peerBlockedChatIds.clear();
    }

    updateBlockBanner();

    if (hasRemoved && state.isActive && state.activeChat?.type === 'personal') {
      refreshPersonalChatBlockStatus(state.activeChat, state.chatEpoch, state.sessionEpoch, {
        force: true,
      });
    }
  }

  function clear() {
    state.chatEpoch += 1;
    state.activeChat = null;
    state.messages = [];
    state.messageMap.clear();
    state.pendingCreatedQueue = [];
    state.pendingEditedMap.clear();
    state.pendingDeletedIds.clear();
    state.pendingReadAtMs = null;
    state.pendingBlockCheckKey = null;
    state.lastBlockCheckChatId = null;
    state.lastBlockCheckAt = 0;
    state.nextCursor = null;
    state.loadingInitial = false;
    state.loadingOlder = false;
    state.initialError = null;
    state.olderError = null;
    state.replyTo = null;
    state.editingMessage = null;
    state.pendingMessageRefreshes.clear();
    clearFileSelection();
    closeContextMenu();
    toggleEmojiPanel(false);
    toggleGifPanel(false);
    resetComposerDraft();
    updateComposerBanner();
    syncAttachmentControlsForMode();
    updateBlockBanner();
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
      updateBlockBanner();
      if (chat.type === 'personal' && chat.peer?.id) {
        refreshPersonalChatBlockStatus(chat, state.chatEpoch, state.sessionEpoch);
      }
      return;
    }

    state.peerBlockedChatIds.delete(chat.id);
    state.pendingBlockCheckKey = null;
    state.lastBlockCheckChatId = null;
    state.lastBlockCheckAt = 0;
    state.activeChat = chat;
    state.replyTo = null;
    state.editingMessage = null;
    state.pendingMessageRefreshes.clear();
    clearFileSelection();
    closeContextMenu();
    toggleEmojiPanel(false);
    toggleGifPanel(false);
    resetComposerDraft();
    updateComposerBanner();
    syncAttachmentControlsForMode();
    updateBlockBanner();
    loadInitialHistory(chat);
  }

  function activate(user, blockedIds = null) {
    const wasActive = state.isActive;
    if (!wasActive) {
      state.sessionEpoch += 1;
    }
    state.isActive = true;
    for (const unsub of state.wsUnsubscribers) {
      unsub();
    }
    state.wsUnsubscribers = [
      wsClient.on('message_created', handleWsMessageCreated),
      wsClient.on('message_edited', handleWsMessageEdited),
      wsClient.on('message_deleted', handleWsMessageDeleted),
      wsClient.on('message_read', handleWsMessageRead),
    ];
    if (blockedIds !== null) {
      state.blockedIds =
        blockedIds instanceof Set
          ? new Set(blockedIds)
          : new Set(Array.isArray(blockedIds) ? blockedIds : []);
    }
    setCurrentUser(user);
    updateBlockBanner();
  }

  function deactivate() {
    state.isActive = false;
    state.sessionEpoch += 1;
    for (const unsub of state.wsUnsubscribers) {
      unsub();
    }
    state.wsUnsubscribers = [];
    state.currentUser = null;
    state.userProfiles.clear();
    state.pendingUserFetches.clear();
    state.blockedIds.clear();
    state.peerBlockedChatIds.clear();
    state.blockSyncVersion += 1;
    clear();
  }

  return {
    activate,
    deactivate,
    setCurrentUser,
    syncBlockedIds,
    openChat,
    clear,
  };
}
