/**
 * Kokogram Main Messenger Controller (HLD §1.7, §4.3, §6)
 *
 * Coordinates:
 *  - Top bar & 2-column layout (sidebar + active chat pane).
 *  - Current user card & temporary profile/logout modal (expanded in Step 4).
 *  - Exact username search (GET /api/v1/users?username=).
 *  - Chat list loading & selection (GET /api/v1/chats).
 *  - Opening personal chats (POST /api/v1/chats/personal).
 */

import { ApiError, api } from '../api.js';
import authService from '../auth.js';
import { formatApiError, formatShortTime, renderAvatar } from '../utils.js';

const USERNAME_PATTERN = /^[A-Za-z0-9_]+$/;

export function initAppView() {
  const viewApp = document.getElementById('view-app');

  // Sidebar: current user & top actions
  const btnMyProfile = document.getElementById('btn-open-my-profile');
  const sidebarUserAvatar = document.getElementById('sidebar-user-avatar');
  const sidebarUserName = document.getElementById('sidebar-user-name');
  const btnOpenContacts = document.getElementById('btn-open-contacts');
  const btnOpenCreateGroup = document.getElementById('btn-open-create-group');

  // Sidebar: user search
  const formSearch = document.getElementById('form-user-search');
  const inputSearch = document.getElementById('input-user-search');
  const btnSearchClear = document.getElementById('btn-search-clear');
  const btnSearchSubmit = document.getElementById('btn-search-submit');
  const searchFeedback = document.getElementById('search-feedback');
  const searchResultCard = document.getElementById('search-result-card');
  const searchResultTrigger = document.getElementById('search-result-trigger');
  const searchResultAvatar = document.getElementById('search-result-avatar');
  const searchResultDot = document.getElementById('search-result-dot');
  const searchResultUsername = document.getElementById('search-result-username');
  const searchResultOnlineDot = document.getElementById('search-result-online-dot');
  const searchResultOnlineText = document.getElementById('search-result-online-text');
  const btnSearchChat = document.getElementById('btn-search-chat');
  const btnSearchAddContact = document.getElementById('btn-search-add-contact');

  // Sidebar: chat list
  const chatListCount = document.getElementById('chat-list-count');
  const chatListEl = document.getElementById('chat-list');

  // Right pane: empty & active chat
  const chatPaneEmpty = document.getElementById('chat-pane-empty');
  const chatPaneActive = document.getElementById('chat-pane-active');
  const chatHeaderAvatar = document.getElementById('chat-header-avatar');
  const chatHeaderDot = document.getElementById('chat-header-dot');
  const chatHeaderTitle = document.getElementById('chat-header-title');
  const chatHeaderSub = document.getElementById('chat-header-sub');
  const btnChatHeaderProfile = document.getElementById('btn-chat-header-profile');

  // Toast
  const appToast = document.getElementById('app-toast');

  // My Profile modal (basic view + logout in Step 2; editing & avatar upload in Step 4)
  const modalMyProfile = document.getElementById('modal-my-profile');
  const btnCloseMyProfile = document.getElementById('btn-close-my-profile');
  const myProfileAvatar = document.getElementById('my-profile-avatar');
  const myProfileUsername = document.getElementById('my-profile-username');
  const myProfileStatusText = document.getElementById('my-profile-status-text');
  const btnLogout = document.getElementById('btn-logout');

  // Create Group modal
  const modalCreateGroup = document.getElementById('modal-create-group');
  const btnCloseCreateGroup = document.getElementById('btn-close-create-group');
  const btnCancelCreateGroup = document.getElementById('btn-cancel-create-group');
  const formCreateGroup = document.getElementById('form-create-group');
  const createGroupAlert = document.getElementById('create-group-alert');
  const inputGroupTitle = document.getElementById('input-group-title');
  const groupTitleCounter = document.getElementById('group-title-counter');
  const errGroupTitle = document.getElementById('err-group-title');
  const btnSubmitCreateGroup = document.getElementById('btn-submit-create-group');

  const state = {
    isActive: false,
    sessionEpoch: 0,
    currentUser: null,
    chats: [],
    chatsLoading: false,
    chatsError: null,
    activeChatId: null,
    searchQuery: '',
    searchResultUser: null,
    onlineStatuses: new Map(),
    toastTimer: null,
  };

  /* ==========================================================================
     Helpers
     ========================================================================== */

  function isUserOnline(userId) {
    return Boolean(userId && state.onlineStatuses.get(userId) === true);
  }

  function showToast(message, variant = 'info') {
    if (!appToast) return;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    appToast.textContent = message;
    appToast.classList.toggle('is-error', variant === 'error');
    appToast.classList.add('is-visible');
    state.toastTimer = setTimeout(() => {
      appToast.classList.remove('is-visible');
      state.toastTimer = null;
    }, 3600);
  }

  const modals = [modalMyProfile, modalCreateGroup].filter(Boolean);

  function openModal(modalEl) {
    if (!modalEl) return;
    for (const m of modals) {
      if (m !== modalEl) closeModal(m);
    }
    modalEl.classList.add('is-open');
    modalEl.setAttribute('aria-hidden', 'false');
  }

  function closeModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.remove('is-open');
    modalEl.setAttribute('aria-hidden', 'true');
  }

  function closeAllModals() {
    for (const m of modals) {
      closeModal(m);
    }
  }

  function bindModalDismiss(modalEl, ...closeButtons) {
    if (!modalEl) return;
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) {
        closeModal(modalEl);
      }
    });
    for (const btn of closeButtons) {
      if (btn) {
        btn.addEventListener('click', () => closeModal(modalEl));
      }
    }
  }

  function clearCreateGroupErrors() {
    if (createGroupAlert) {
      createGroupAlert.textContent = '';
      createGroupAlert.classList.remove('is-visible', 'is-warning');
    }
    if (errGroupTitle) {
      errGroupTitle.textContent = '';
      errGroupTitle.classList.remove('is-visible');
    }
    if (inputGroupTitle) {
      inputGroupTitle.classList.remove('has-error');
      inputGroupTitle.removeAttribute('aria-invalid');
    }
  }

  function updateGroupTitleCounter() {
    if (!groupTitleCounter || !inputGroupTitle) return;
    const len = inputGroupTitle.value.length;
    groupTitleCounter.textContent = `${len} / 20`;
    groupTitleCounter.classList.toggle('is-limit', len >= 20);
  }

  function openCreateGroupModal() {
    if (formCreateGroup) formCreateGroup.reset();
    clearCreateGroupErrors();
    updateGroupTitleCounter();
    openModal(modalCreateGroup);
    inputGroupTitle?.focus();
  }

  function getActiveChat() {
    if (!state.activeChatId) return null;
    return state.chats.find((c) => c.id === state.activeChatId) || null;
  }

  /* ==========================================================================
     Rendering
     ========================================================================== */

  function renderCurrentUser() {
    const user = state.currentUser;
    if (!user) return;

    renderAvatar(sidebarUserAvatar, {
      avatarUrl: user.avatar_url,
      name: user.username,
      isGroup: false,
    });
    if (sidebarUserName) {
      sidebarUserName.textContent = user.username || '';
    }

    renderAvatar(myProfileAvatar, {
      avatarUrl: user.avatar_url,
      name: user.username,
      isGroup: false,
    });
    if (myProfileUsername) {
      myProfileUsername.textContent = `@${user.username || ''}`;
    }
    if (myProfileStatusText) {
      myProfileStatusText.textContent = user.status || 'Статус не указан';
    }
  }

  function setSearchFeedback(message, isError = false) {
    if (!searchFeedback) return;
    if (!message) {
      searchFeedback.textContent = '';
      searchFeedback.classList.remove('is-visible', 'is-error');
      return;
    }
    searchFeedback.textContent = message;
    searchFeedback.classList.toggle('is-error', isError);
    searchFeedback.classList.add('is-visible');
  }

  function renderSearchResult() {
    if (!searchResultCard) return;
    const user = state.searchResultUser;
    if (!user) {
      searchResultCard.classList.remove('is-visible');
      return;
    }

    const online = isUserOnline(user.id);
    const isSelf = state.currentUser && user.id === state.currentUser.id;

    const searchAvatarInner = searchResultAvatar?.querySelector('.avatar-content');
    renderAvatar(searchAvatarInner, {
      avatarUrl: user.avatar_url,
      name: user.username,
      isGroup: false,
    });
    if (searchResultDot) {
      searchResultDot.classList.toggle('is-online', online);
    }
    if (searchResultUsername) {
      searchResultUsername.textContent = isSelf ? `@${user.username} (вы)` : `@${user.username}`;
    }
    if (searchResultOnlineDot) {
      searchResultOnlineDot.classList.toggle('is-online', online);
    }
    if (searchResultOnlineText) {
      searchResultOnlineText.textContent = online ? 'Online' : 'Offline';
      searchResultOnlineText.classList.toggle('status-label-online', online);
      searchResultOnlineText.classList.toggle('status-label-offline', !online);
    }
    if (btnSearchChat) {
      btnSearchChat.disabled = Boolean(isSelf);
    }
    if (btnSearchAddContact) {
      btnSearchAddContact.disabled = Boolean(isSelf);
    }

    searchResultCard.classList.add('is-visible');
  }

  function renderChatList() {
    if (!chatListEl) return;

    if (chatListCount) {
      chatListCount.textContent = state.chats.length > 0 ? String(state.chats.length) : '';
    }

    chatListEl.textContent = '';

    if (state.chatsLoading && state.chats.length === 0) {
      const loadingEl = document.createElement('div');
      loadingEl.className = 'chat-list-state';
      loadingEl.textContent = 'Загрузка чатов...';
      chatListEl.appendChild(loadingEl);
      return;
    }

    if (state.chatsError && state.chats.length === 0) {
      const errWrap = document.createElement('div');
      errWrap.className = 'chat-list-state is-error';

      const msgEl = document.createElement('div');
      msgEl.textContent = state.chatsError;
      msgEl.style.marginBottom = '10px';

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-cyan btn-sm';
      retryBtn.textContent = 'Повторить';
      retryBtn.addEventListener('click', () => loadChats());

      errWrap.appendChild(msgEl);
      errWrap.appendChild(retryBtn);
      chatListEl.appendChild(errWrap);
      return;
    }

    if (state.chats.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'chat-list-state';
      emptyEl.textContent = 'Чатов пока нет. Найдите пользователя по username или создайте группу.';
      chatListEl.appendChild(emptyEl);
      return;
    }

    for (const chat of state.chats) {
      const isGroup = chat.type === 'group';
      const peer = chat.peer || null;
      const title = isGroup ? chat.title || 'Без названия' : peer?.username || 'Пользователь';
      const avatarUrl = isGroup ? chat.avatar_url : peer?.avatar_url;
      const online = !isGroup && peer ? isUserOnline(peer.id) : false;

      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'chat-item';
      if (chat.id === state.activeChatId) {
        itemBtn.classList.add('is-active');
      }
      itemBtn.dataset.chatId = chat.id;

      const avatarBox = document.createElement('div');
      avatarBox.className = isGroup ? 'avatar-box is-group' : 'avatar-box is-pink';
      const avatarInner = document.createElement('span');
      avatarInner.className = 'avatar-content';
      renderAvatar(avatarInner, { avatarUrl, name: title, isGroup });
      avatarBox.appendChild(avatarInner);

      if (!isGroup && peer) {
        const dot = document.createElement('span');
        dot.className = online ? 'presence-dot is-online' : 'presence-dot';
        dot.title = online ? 'Online' : 'Offline';
        avatarBox.appendChild(dot);
      }

      const body = document.createElement('div');
      body.className = 'chat-item-body';

      const topRow = document.createElement('div');
      topRow.className = 'chat-item-top';

      const titleEl = document.createElement('span');
      titleEl.className = 'chat-item-title';
      titleEl.textContent = title;

      const timeEl = document.createElement('span');
      timeEl.className = 'chat-item-time';
      timeEl.textContent = formatShortTime(chat.created_at);

      topRow.appendChild(titleEl);
      topRow.appendChild(timeEl);

      const subEl = document.createElement('div');
      subEl.className = 'chat-item-sub';
      if (isGroup) {
        subEl.textContent = 'Групповой чат';
      } else {
        subEl.textContent = peer?.status ? peer.status : online ? 'Online' : 'Offline';
      }

      body.appendChild(topRow);
      body.appendChild(subEl);

      itemBtn.appendChild(avatarBox);
      itemBtn.appendChild(body);
      itemBtn.addEventListener('click', () => selectChat(chat.id));

      chatListEl.appendChild(itemBtn);
    }
  }

  function renderActiveChat() {
    const chat = getActiveChat();
    if (!chat) {
      if (chatPaneEmpty) chatPaneEmpty.classList.remove('is-hidden');
      if (chatPaneActive) chatPaneActive.classList.remove('is-visible');
      return;
    }

    if (chatPaneEmpty) chatPaneEmpty.classList.add('is-hidden');
    if (chatPaneActive) chatPaneActive.classList.add('is-visible');

    const isGroup = chat.type === 'group';
    const peer = chat.peer || null;
    const title = isGroup ? chat.title || 'Без названия' : peer?.username || 'Пользователь';
    const avatarUrl = isGroup ? chat.avatar_url : peer?.avatar_url;

    const avatarInner = chatHeaderAvatar?.querySelector('.avatar-content');
    if (avatarInner) {
      renderAvatar(avatarInner, { avatarUrl, name: title, isGroup });
    }
    if (chatHeaderAvatar) {
      chatHeaderAvatar.classList.toggle('is-group', isGroup);
      chatHeaderAvatar.classList.toggle('is-pink', !isGroup);
    }

    if (chatHeaderTitle) {
      chatHeaderTitle.textContent = title;
    }

    if (chatHeaderSub) {
      chatHeaderSub.textContent = '';
      if (isGroup) {
        if (chatHeaderDot) chatHeaderDot.style.display = 'none';
        const subText = document.createElement('span');
        subText.textContent = `Групповой чат • роль: ${chat.my_role || 'member'}`;
        chatHeaderSub.appendChild(subText);
      } else {
        const online = peer ? isUserOnline(peer.id) : false;
        if (chatHeaderDot) {
          chatHeaderDot.style.display = '';
          chatHeaderDot.classList.toggle('is-online', online);
        }

        const inlineDot = document.createElement('span');
        inlineDot.className = online ? 'inline-dot is-online' : 'inline-dot';

        const stateLabel = document.createElement('span');
        stateLabel.className = online ? 'status-label-online' : 'status-label-offline';
        stateLabel.textContent = online ? 'Online' : 'Offline';

        chatHeaderSub.appendChild(inlineDot);
        chatHeaderSub.appendChild(stateLabel);

        if (peer?.status) {
          const bioSpan = document.createElement('span');
          bioSpan.textContent = `• ${peer.status}`;
          chatHeaderSub.appendChild(bioSpan);
        }
      }
    }

    if (btnChatHeaderProfile) {
      btnChatHeaderProfile.style.display = isGroup ? 'none' : '';
    }
  }

  /* ==========================================================================
     Data Operations
     ========================================================================== */

  async function loadChats() {
    if (!state.isActive) return;
    const epoch = state.sessionEpoch;
    state.chatsLoading = true;
    state.chatsError = null;
    renderChatList();

    try {
      const response = await api.get('/chats');
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      const items = Array.isArray(response?.items) ? response.items : [];
      state.chats = items;
      if (state.activeChatId && !items.some((c) => c.id === state.activeChatId)) {
        state.activeChatId = null;
      }
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      state.chatsError = formatApiError(err, 'Не удалось загрузить список чатов');
    } finally {
      if (state.isActive && epoch === state.sessionEpoch) {
        state.chatsLoading = false;
        renderChatList();
        renderActiveChat();
      }
    }
  }

  function selectChat(chatId) {
    state.activeChatId = chatId;
    renderChatList();
    renderActiveChat();
  }

  function upsertChat(chat, { select = false } = {}) {
    if (!chat || !chat.id) return;
    const idx = state.chats.findIndex((c) => c.id === chat.id);
    if (idx >= 0) {
      state.chats[idx] = chat;
    } else {
      state.chats.unshift(chat);
    }
    if (select) {
      state.activeChatId = chat.id;
    }
    renderChatList();
    renderActiveChat();
  }

  async function openPersonalChat(userId) {
    if (!userId) return;
    try {
      if (btnSearchChat) btnSearchChat.disabled = true;
      const chat = await api.post('/chats/personal', { user_id: userId });
      if (!state.isActive) return;
      upsertChat(chat, { select: true });
    } catch (err) {
      showToast(formatApiError(err, 'Не удалось открыть личный чат'), 'error');
    } finally {
      if (btnSearchChat && state.searchResultUser) {
        const isSelf = state.currentUser && state.searchResultUser.id === state.currentUser.id;
        btnSearchChat.disabled = Boolean(isSelf);
      }
    }
  }

  function clearSearch() {
    state.searchQuery = '';
    state.searchResultUser = null;
    if (inputSearch) inputSearch.value = '';
    if (btnSearchClear) btnSearchClear.classList.remove('is-visible');
    setSearchFeedback('');
    renderSearchResult();
  }

  async function handleSearchSubmit(e) {
    e.preventDefault();
    const rawQuery = (inputSearch?.value || '').trim();
    state.searchResultUser = null;
    renderSearchResult();

    if (!rawQuery) {
      setSearchFeedback('Введите точный username для поиска', true);
      return;
    }

    if (rawQuery.length < 3 || rawQuery.length > 12 || !USERNAME_PATTERN.test(rawQuery)) {
      setSearchFeedback('Username: 3–12 символов (латиница, цифры, «_»)', true);
      return;
    }

    const epoch = state.sessionEpoch;
    state.searchQuery = rawQuery;
    setSearchFeedback('Поиск...');
    if (btnSearchSubmit) btnSearchSubmit.disabled = true;

    try {
      const response = await api.get(`/users?username=${encodeURIComponent(rawQuery)}`);
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      const items = Array.isArray(response?.items) ? response.items : [];
      if (items.length === 0) {
        setSearchFeedback('Пользователь не найден');
        return;
      }

      setSearchFeedback('');
      state.searchResultUser = items[0];
      renderSearchResult();
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      if (err instanceof ApiError && err.code === 'validation_error') {
        setSearchFeedback('Username: 3–12 символов (латиница, цифры, «_»)', true);
      } else {
        setSearchFeedback(formatApiError(err, 'Ошибка поиска'), true);
      }
    } finally {
      if (btnSearchSubmit) btnSearchSubmit.disabled = false;
    }
  }

  async function handleCreateGroupSubmit(e) {
    e.preventDefault();
    clearCreateGroupErrors();

    const rawTitle = inputGroupTitle?.value || '';
    const trimmedTitle = rawTitle.trim();

    if (trimmedTitle.length < 1 || trimmedTitle.length > 20) {
      if (inputGroupTitle) {
        inputGroupTitle.classList.add('has-error');
        inputGroupTitle.setAttribute('aria-invalid', 'true');
      }
      if (errGroupTitle) {
        errGroupTitle.textContent = 'Название группы должно содержать от 1 до 20 символов';
        errGroupTitle.classList.add('is-visible');
      }
      return;
    }

    const epoch = state.sessionEpoch;
    if (btnSubmitCreateGroup) {
      btnSubmitCreateGroup.disabled = true;
      btnSubmitCreateGroup.textContent = 'СОЗДАНИЕ...';
    }

    try {
      const createdChat = await api.post('/chats/groups', { title: trimmedTitle });
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      upsertChat(createdChat, { select: true });
      closeModal(modalCreateGroup);
      showToast(`Группа «${createdChat.title}» создана`);
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      if (err instanceof ApiError && err.code === 'validation_error') {
        if (inputGroupTitle) {
          inputGroupTitle.classList.add('has-error');
          inputGroupTitle.setAttribute('aria-invalid', 'true');
        }
        if (errGroupTitle) {
          errGroupTitle.textContent = 'Ошибка (title_length): Название группы должно быть от 1 до 20 символов';
          errGroupTitle.classList.add('is-visible');
        }
      } else if (createGroupAlert) {
        createGroupAlert.textContent = formatApiError(err, 'Не удалось создать группу');
        createGroupAlert.classList.add('is-visible');
      }
    } finally {
      if (btnSubmitCreateGroup) {
        btnSubmitCreateGroup.disabled = false;
        btnSubmitCreateGroup.textContent = 'СОЗДАТЬ';
      }
    }
  }

  /* ==========================================================================
     Event Listeners
     ========================================================================== */

  if (formSearch) {
    formSearch.addEventListener('submit', handleSearchSubmit);
  }

  if (inputSearch) {
    inputSearch.addEventListener('input', () => {
      const hasVal = Boolean(inputSearch.value.trim());
      if (btnSearchClear) {
        btnSearchClear.classList.toggle('is-visible', hasVal);
      }
      if (!inputSearch.value.trim()) {
        state.searchResultUser = null;
        setSearchFeedback('');
        renderSearchResult();
      }
    });
  }

  if (btnSearchClear) {
    btnSearchClear.addEventListener('click', () => {
      clearSearch();
      inputSearch?.focus();
    });
  }

  if (btnSearchChat) {
    btnSearchChat.addEventListener('click', () => {
      if (state.searchResultUser) {
        openPersonalChat(state.searchResultUser.id);
      }
    });
  }

  if (btnSearchAddContact) {
    btnSearchAddContact.addEventListener('click', () => {
      showToast('Добавление в контакты будет доступно на шаге контактов');
    });
  }

  if (searchResultTrigger) {
    const handleOpenSearchProfile = () => {
      if (state.searchResultUser) {
        showToast(`Профиль @${state.searchResultUser.username} будет доступен на шаге контактов`);
      }
    };
    searchResultTrigger.addEventListener('click', handleOpenSearchProfile);
    searchResultTrigger.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleOpenSearchProfile();
      }
    });
  }

  if (btnChatHeaderProfile) {
    btnChatHeaderProfile.addEventListener('click', () => {
      const chat = getActiveChat();
      if (chat?.peer) {
        showToast(`Профиль @${chat.peer.username} будет доступен на шаге контактов`);
      }
    });
  }

  if (btnOpenContacts) {
    btnOpenContacts.addEventListener('click', () => {
      showToast('Контакты и чёрный список будут добавлены на следующем шаге');
    });
  }

  if (btnOpenCreateGroup) {
    btnOpenCreateGroup.addEventListener('click', openCreateGroupModal);
  }

  if (inputGroupTitle) {
    inputGroupTitle.addEventListener('input', () => {
      updateGroupTitleCounter();
      if (errGroupTitle?.classList.contains('is-visible')) {
        clearCreateGroupErrors();
      }
    });
  }

  if (formCreateGroup) {
    formCreateGroup.addEventListener('submit', handleCreateGroupSubmit);
  }

  if (btnMyProfile) {
    btnMyProfile.addEventListener('click', () => {
      renderCurrentUser();
      openModal(modalMyProfile);
    });
  }

  bindModalDismiss(modalMyProfile, btnCloseMyProfile);
  bindModalDismiss(modalCreateGroup, btnCloseCreateGroup, btnCancelCreateGroup);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllModals();
    }
  });

  if (btnLogout) {
    btnLogout.addEventListener('click', async () => {
      try {
        btnLogout.disabled = true;
        btnLogout.textContent = 'ВЫХОД...';
        await authService.logout();
      } finally {
        closeModal(modalMyProfile);
        btnLogout.disabled = false;
        btnLogout.textContent = 'ВЫЙТИ';
      }
    });
  }

  /* ==========================================================================
     Lifecycle API
     ========================================================================== */

  function activate(user) {
    const wasActive = state.isActive;
    state.isActive = true;
    state.currentUser = user;
    if (viewApp) viewApp.classList.add('is-active');
    renderCurrentUser();

    if (!wasActive) {
      state.sessionEpoch += 1;
      renderActiveChat();
      loadChats();
    } else {
      renderSearchResult();
      renderChatList();
      renderActiveChat();
    }
  }

  function deactivate() {
    state.isActive = false;
    state.sessionEpoch += 1;
    state.currentUser = null;
    state.chats = [];
    state.chatsLoading = false;
    state.chatsError = null;
    state.activeChatId = null;
    state.onlineStatuses.clear();
    clearSearch();
    closeAllModals();
    if (viewApp) viewApp.classList.remove('is-active');
    renderChatList();
    renderActiveChat();
  }

  return {
    activate,
    deactivate,
    loadChats,
    upsertChat,
    openPersonalChat,
  };
}
