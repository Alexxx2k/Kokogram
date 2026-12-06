/**
 * Kokogram Main Messenger Controller (HLD §1.7, §4.3, §4.4, §6)
 *
 * Coordinates:
 *  - Top bar & 2-column layout (sidebar + active chat pane).
 *  - Current user card & My Profile modal (F_Prof_1–10, logout).
 *  - Exact username search (GET /api/v1/users?username=).
 *  - Chat list loading, selection, personal chat opening & group creation.
 *  - Contacts, blacklist & other user profile modals (F_Cont_1–4, F_Block_1–7).
 *  - Live WebSocket online statuses (status_snapshot, status_changed).
 */

import { ApiError, api, setStoredUser } from '../api.js';
import authService from '../auth.js';
import { codePointLength } from '../formatting.js';
import { formatApiError, formatShortTime, renderAvatar } from '../utils.js';
import wsClient from '../ws.js';
import { initChatView } from './chat.js';
import { initGroupView } from './group.js';

const USERNAME_PATTERN = /^[A-Za-z0-9_]+$/;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 5 242 880 bytes (NF_Units_1)
const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png']);
const ALLOWED_AVATAR_EXT = /\.(jpe?g|png)$/i;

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
  const btnChatHeaderGroup = document.getElementById('btn-chat-header-group');

  // Toast
  const appToast = document.getElementById('app-toast');

  // My Profile modal (F_Prof_1–10)
  const modalMyProfile = document.getElementById('modal-my-profile');
  const btnCloseMyProfile = document.getElementById('btn-close-my-profile');
  const myProfileAlert = document.getElementById('my-profile-alert');
  const myProfileAvatar = document.getElementById('my-profile-avatar');
  const myProfileUsername = document.getElementById('my-profile-username');
  const inputMyAvatar = document.getElementById('input-my-avatar');
  const btnUploadAvatar = document.getElementById('btn-upload-avatar');
  const myProfileAvatarError = document.getElementById('my-profile-avatar-error');
  const formMyProfile = document.getElementById('form-my-profile');
  const inputMyUsername = document.getElementById('input-my-username');
  const errMyUsername = document.getElementById('err-my-username');
  const inputMyStatus = document.getElementById('input-my-status');
  const myStatusCounter = document.getElementById('my-status-counter');
  const errMyStatus = document.getElementById('err-my-status');
  const btnSaveMyProfile = document.getElementById('btn-save-my-profile');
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

  // Contacts & Blacklist modal (F_Cont_1–4, F_Block_4–7)
  const modalContacts = document.getElementById('modal-contacts');
  const btnCloseContacts = document.getElementById('btn-close-contacts');
  const contactsAlert = document.getElementById('contacts-alert');
  const contactsCounter = document.getElementById('contacts-counter');
  const contactsListEl = document.getElementById('contacts-list');
  const blocksListEl = document.getElementById('blocks-list');

  // Other User Profile modal
  const modalUserProfile = document.getElementById('modal-user-profile');
  const btnCloseUserProfile = document.getElementById('btn-close-user-profile');
  const userProfileAlert = document.getElementById('user-profile-alert');
  const userProfileAvatar = document.getElementById('user-profile-avatar');
  const userProfileDot = document.getElementById('user-profile-dot');
  const userProfileUsername = document.getElementById('user-profile-username');
  const userProfileOnlineDot = document.getElementById('user-profile-online-dot');
  const userProfileOnlineText = document.getElementById('user-profile-online-text');
  const userProfileDetailUsername = document.getElementById('user-profile-detail-username');
  const userProfileDetailStatus = document.getElementById('user-profile-detail-status');
  const btnUserProfileChat = document.getElementById('btn-user-profile-chat');
  const btnUserProfileContact = document.getElementById('btn-user-profile-contact');
  const btnUserProfileBlock = document.getElementById('btn-user-profile-block');

  const state = {
    isActive: false,
    sessionEpoch: 0,
    currentUser: null,
    chats: [],
    chatsLoading: false,
    chatsError: null,
    activeChatId: null,
    contacts: [],
    contactIds: new Set(),
    contactsLoaded: false,
    contactsLoading: false,
    blocks: [],
    blockedIds: new Set(),
    blocksLoaded: false,
    blocksLoading: false,
    viewedUserProfile: null,
    searchResultUser: null,
    onlineStatuses: new Map(),
    activePresenceSubscriptions: new Set(),
    wsUnsubscribers: [],
    toastTimer: null,
  };

  const chatView = initChatView({ onToast: showToast });
  const groupView = initGroupView({
    getCurrentUser: () => state.currentUser,
    getChats: () => state.chats,
    getChatById: (chatId) => state.chats.find((c) => c.id === chatId) || null,
    getContacts: () => state.contacts,
    refreshContacts: () => loadContactsAndBlocks({ silent: true }),
    onChatUpdated: (updatedChat) => upsertChat(updatedChat, { select: false }),
    onChatRemoved: (chatId) => removeChat(chatId),
    onOpenUserProfile: (user) => openUserProfileModal(user),
    onToast: showToast,
    onBeforeOpen: () => closeBackdropModals(),
  });

  /* ==========================================================================
     Helpers
     ========================================================================== */

  function isUserOnline(userId) {
    if (!userId) return false;
    if (state.currentUser && userId === state.currentUser.id) return true;
    return state.onlineStatuses.get(userId) === true;
  }

  function applyPresenceToIndicators({ dotEl, inlineDotEl, textEl, online, uppercase = false }) {
    if (dotEl) {
      dotEl.classList.toggle('is-online', online);
      dotEl.title = online ? 'Online' : 'Offline';
    }
    if (inlineDotEl) {
      inlineDotEl.classList.toggle('is-online', online);
    }
    if (textEl) {
      textEl.textContent = uppercase ? (online ? 'ONLINE' : 'OFFLINE') : (online ? 'Online' : 'Offline');
      textEl.classList.toggle('status-label-online', online);
      textEl.classList.toggle('status-label-offline', !online);
    }
  }

  function updateChatListPresence(targetIds = null) {
    if (!chatListEl) return;
    const rows = chatListEl.querySelectorAll('.chat-item[data-user-id]');
    for (const row of rows) {
      const userId = row.dataset.userId;
      if (!userId || (targetIds && !targetIds.has(userId))) continue;
      const online = isUserOnline(userId);
      const dotEl = row.querySelector('.presence-dot');
      const subEl = row.querySelector('.chat-item-sub[data-presence-fallback="true"]');
      applyPresenceToIndicators({ dotEl, online });
      if (subEl) {
        subEl.textContent = online ? 'Online' : 'Offline';
      }
    }
  }

  function updateActiveChatPresence(targetIds = null) {
    const chat = getActiveChat();
    if (!chat || chat.type !== 'personal' || !chat.peer?.id) return;
    const peerId = chat.peer.id;
    if (targetIds && !targetIds.has(peerId)) return;

    const online = isUserOnline(peerId);
    const inlineDotEl = chatHeaderSub?.querySelector('.inline-dot');
    const textEl = chatHeaderSub?.querySelector('.chat-header-presence-text');
    applyPresenceToIndicators({
      dotEl: chatHeaderDot,
      inlineDotEl,
      textEl,
      online,
    });
  }

  function updateSearchResultPresence(targetIds = null) {
    const user = state.searchResultUser;
    if (!user?.id) return;
    if (targetIds && !targetIds.has(user.id)) return;

    applyPresenceToIndicators({
      dotEl: searchResultDot,
      inlineDotEl: searchResultOnlineDot,
      textEl: searchResultOnlineText,
      online: isUserOnline(user.id),
    });
  }

  function updateContactsModalPresence(targetIds = null) {
    if (!contactsListEl) return;
    const rows = contactsListEl.querySelectorAll('.contact-row[data-user-id]');
    for (const row of rows) {
      const userId = row.dataset.userId;
      if (!userId || (targetIds && !targetIds.has(userId))) continue;
      applyPresenceToIndicators({
        dotEl: row.querySelector('.presence-dot'),
        inlineDotEl: row.querySelector('.inline-dot'),
        textEl: row.querySelector('.contact-presence-text'),
        online: isUserOnline(userId),
      });
    }
  }

  function updateUserProfilePresence(targetIds = null) {
    const user = state.viewedUserProfile;
    if (!user?.id) return;
    if (targetIds && !targetIds.has(user.id)) return;

    applyPresenceToIndicators({
      dotEl: userProfileDot,
      inlineDotEl: userProfileOnlineDot,
      textEl: userProfileOnlineText,
      online: isUserOnline(user.id),
      uppercase: true,
    });
  }

  function renderAllPresenceViews(changedUserIds = null) {
    if (!state.isActive) return;
    const targetIds = changedUserIds ? new Set(changedUserIds) : null;
    updateChatListPresence(targetIds);
    updateActiveChatPresence(targetIds);
    updateSearchResultPresence(targetIds);
    if (modalContacts?.classList.contains('is-open')) {
      updateContactsModalPresence(targetIds);
    }
    if (modalUserProfile?.classList.contains('is-open')) {
      updateUserProfilePresence(targetIds);
    }
  }

  function syncPresenceSubscriptions() {
    if (!state.isActive) return;

    const myId = state.currentUser?.id || null;
    const desiredIds = new Set();

    for (const chat of state.chats) {
      if (chat.type === 'personal' && chat.peer?.id && chat.peer.id !== myId) {
        desiredIds.add(chat.peer.id);
      }
    }
    for (const contact of state.contacts) {
      if (contact?.id && contact.id !== myId) {
        desiredIds.add(contact.id);
      }
    }
    if (state.searchResultUser?.id && state.searchResultUser.id !== myId) {
      desiredIds.add(state.searchResultUser.id);
    }
    if (state.viewedUserProfile?.id && state.viewedUserProfile.id !== myId) {
      desiredIds.add(state.viewedUserProfile.id);
    }

    const toAdd = [];
    for (const id of desiredIds) {
      if (!state.activePresenceSubscriptions.has(id)) {
        state.activePresenceSubscriptions.add(id);
        toAdd.push(id);
      }
    }

    const toRemove = [];
    for (const id of state.activePresenceSubscriptions) {
      if (!desiredIds.has(id)) {
        state.activePresenceSubscriptions.delete(id);
        state.onlineStatuses.delete(id);
        toRemove.push(id);
      }
    }

    if (toAdd.length > 0) {
      wsClient.subscribeStatus(toAdd);
    }
    if (toRemove.length > 0) {
      wsClient.unsubscribeStatus(toRemove);
    }
  }

  function handleStatusSnapshot(payload) {
    if (!state.isActive) return;
    const statuses = Array.isArray(payload?.statuses) ? payload.statuses : [];
    const changedIds = [];
    for (const item of statuses) {
      if (typeof item?.user_id === 'string' && item.user_id) {
        state.onlineStatuses.set(item.user_id, Boolean(item.online));
        changedIds.push(item.user_id);
      }
    }
    if (changedIds.length > 0) {
      renderAllPresenceViews(changedIds);
    }
  }

  function handleStatusChanged(payload) {
    if (!state.isActive) return;
    const userId = payload?.user_id;
    if (typeof userId !== 'string' || !userId) return;
    state.onlineStatuses.set(userId, Boolean(payload.online));
    renderAllPresenceViews([userId]);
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

  const modals = [modalMyProfile, modalCreateGroup, modalContacts, modalUserProfile].filter(Boolean);

  function closeBackdropModals() {
    for (const m of modals) {
      closeModal(m);
    }
  }

  function openModal(modalEl) {
    if (!modalEl) return;
    groupView.close();
    for (const m of modals) {
      if (m !== modalEl) closeModal(m);
    }
    modalEl.classList.add('is-open');
    modalEl.setAttribute('aria-hidden', 'false');
  }

  function closeModal(modalEl) {
    if (!modalEl) return;
    const wasOpen = modalEl.classList.contains('is-open');
    modalEl.classList.remove('is-open');
    modalEl.setAttribute('aria-hidden', 'true');
    if (wasOpen && modalEl === modalUserProfile) {
      state.viewedUserProfile = null;
      syncPresenceSubscriptions();
    }
  }

  function closeAllModals() {
    closeBackdropModals();
    groupView.close();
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

  function clearMyProfileErrors() {
    if (myProfileAlert) {
      myProfileAlert.textContent = '';
      myProfileAlert.classList.remove('is-visible', 'is-warning');
    }
    if (myProfileAvatarError) {
      myProfileAvatarError.textContent = '';
      myProfileAvatarError.classList.remove('is-visible');
    }
    for (const errEl of [errMyUsername, errMyStatus]) {
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.remove('is-visible');
      }
    }
    for (const inp of [inputMyUsername, inputMyStatus]) {
      if (inp) {
        inp.classList.remove('has-error');
        inp.removeAttribute('aria-invalid');
      }
    }
  }

  function setMyFieldError(inputEl, errorEl, message) {
    if (inputEl) {
      inputEl.classList.add('has-error');
      inputEl.setAttribute('aria-invalid', 'true');
    }
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.add('is-visible');
    }
  }

  function updateMyStatusCounter() {
    if (!myStatusCounter || !inputMyStatus) return;
    const len = codePointLength(inputMyStatus.value);
    myStatusCounter.textContent = `${len} / 20`;
    myStatusCounter.classList.toggle('is-limit', len === 20);
    myStatusCounter.classList.toggle('is-over', len > 20);
  }

  function openMyProfileModal() {
    if (!state.currentUser) return;
    clearMyProfileErrors();
    renderCurrentUser();
    if (inputMyUsername) {
      inputMyUsername.value = state.currentUser.username || '';
    }
    if (inputMyStatus) {
      inputMyStatus.value = state.currentUser.status || '';
    }
    if (inputMyAvatar) {
      inputMyAvatar.value = '';
    }
    updateMyStatusCounter();
    openModal(modalMyProfile);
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
    const len = codePointLength(inputGroupTitle.value);
    groupTitleCounter.textContent = `${len} / 20`;
    groupTitleCounter.classList.toggle('is-limit', len === 20);
    groupTitleCounter.classList.toggle('is-over', len > 20);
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

    const isSelf = state.currentUser && user.id === state.currentUser.id;
    const isContact = state.contactIds.has(user.id);

    const searchAvatarInner = searchResultAvatar?.querySelector('.avatar-content');
    renderAvatar(searchAvatarInner, {
      avatarUrl: user.avatar_url,
      name: user.username,
      isGroup: false,
    });
    if (searchResultUsername) {
      searchResultUsername.textContent = isSelf ? `@${user.username} (вы)` : `@${user.username}`;
    }
    updateSearchResultPresence();
    if (btnSearchChat) {
      btnSearchChat.disabled = Boolean(isSelf);
    }
    if (btnSearchAddContact) {
      btnSearchAddContact.disabled = Boolean(isSelf || isContact);
      btnSearchAddContact.textContent = isContact ? 'В контактах' : '+Контакт';
    }

    searchResultCard.classList.add('is-visible');
  }

  function renderContactsModal() {
    if (contactsCounter) {
      const count = state.contacts.length;
      contactsCounter.textContent = `${count} / 50`;
      contactsCounter.classList.toggle('is-full', count >= 50);
    }

    if (contactsListEl) {
      contactsListEl.textContent = '';
      if (state.contactsLoading && !state.contactsLoaded) {
        const loadingEl = document.createElement('div');
        loadingEl.className = 'contacts-empty';
        loadingEl.textContent = 'Загрузка контактов...';
        contactsListEl.appendChild(loadingEl);
      } else if (state.contacts.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.className = 'contacts-empty';
        emptyEl.textContent = 'Список контактов пуст. Найдите пользователя по username, чтобы добавить его.';
        contactsListEl.appendChild(emptyEl);
      } else {
        for (const contact of state.contacts) {
          const online = isUserOnline(contact.id);
          const row = document.createElement('div');
          row.className = 'contact-row';
          row.dataset.userId = contact.id;

          const userBtn = document.createElement('button');
          userBtn.type = 'button';
          userBtn.className = 'contact-row-user';
          userBtn.addEventListener('click', () => openUserProfileModal(contact));

          const avatarBox = document.createElement('div');
          avatarBox.className = 'avatar-box';
          const avatarInner = document.createElement('span');
          avatarInner.className = 'avatar-content';
          renderAvatar(avatarInner, {
            avatarUrl: contact.avatar_url,
            name: contact.username,
            isGroup: false,
          });
          const dot = document.createElement('span');
          dot.className = 'presence-dot';
          avatarBox.appendChild(avatarInner);
          avatarBox.appendChild(dot);

          const meta = document.createElement('div');
          meta.className = 'contact-row-meta';
          const nameEl = document.createElement('div');
          nameEl.className = 'contact-row-name';
          nameEl.textContent = `@${contact.username}`;
          const subEl = document.createElement('div');
          subEl.className = 'contact-row-sub';
          const inlineDot = document.createElement('span');
          inlineDot.className = 'inline-dot';
          const statusLbl = document.createElement('span');
          statusLbl.className = 'contact-presence-text';
          applyPresenceToIndicators({
            dotEl: dot,
            inlineDotEl: inlineDot,
            textEl: statusLbl,
            online,
          });
          subEl.appendChild(inlineDot);
          subEl.appendChild(statusLbl);

          meta.appendChild(nameEl);
          meta.appendChild(subEl);
          userBtn.appendChild(avatarBox);
          userBtn.appendChild(meta);

          const chatBtn = document.createElement('button');
          chatBtn.type = 'button';
          chatBtn.className = 'btn btn-cyan btn-sm';
          chatBtn.textContent = 'ЧАТ';
          chatBtn.addEventListener('click', async () => {
            chatBtn.disabled = true;
            try {
              await openPersonalChat(contact.id, { closeModalsOnSuccess: true });
            } finally {
              chatBtn.disabled = false;
            }
          });

          row.appendChild(userBtn);
          row.appendChild(chatBtn);
          contactsListEl.appendChild(row);
        }
      }
    }

    if (blocksListEl) {
      blocksListEl.textContent = '';
      if (state.blocksLoading && !state.blocksLoaded) {
        const loadingEl = document.createElement('div');
        loadingEl.className = 'contacts-empty';
        loadingEl.textContent = 'Загрузка чёрного списка...';
        blocksListEl.appendChild(loadingEl);
      } else if (state.blocks.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.className = 'contacts-empty';
        emptyEl.textContent = 'Заблокированных пользователей нет';
        blocksListEl.appendChild(emptyEl);
      } else {
        for (const blocked of state.blocks) {
          const row = document.createElement('div');
          row.className = 'contact-row';

          const userBtn = document.createElement('button');
          userBtn.type = 'button';
          userBtn.className = 'contact-row-user';
          userBtn.addEventListener('click', () => openUserProfileModal(blocked));

          const avatarBox = document.createElement('div');
          avatarBox.className = 'avatar-box is-pink';
          const avatarInner = document.createElement('span');
          avatarInner.className = 'avatar-content';
          renderAvatar(avatarInner, {
            avatarUrl: blocked.avatar_url,
            name: blocked.username,
            isGroup: false,
          });
          avatarBox.appendChild(avatarInner);

          const meta = document.createElement('div');
          meta.className = 'contact-row-meta';
          const nameEl = document.createElement('div');
          nameEl.className = 'contact-row-name';
          nameEl.textContent = `@${blocked.username}`;
          meta.appendChild(nameEl);

          userBtn.appendChild(avatarBox);
          userBtn.appendChild(meta);

          const unblockBtn = document.createElement('button');
          unblockBtn.type = 'button';
          unblockBtn.className = 'btn btn-cyan btn-sm';
          unblockBtn.textContent = 'РАЗБЛОКИРОВАТЬ';
          unblockBtn.addEventListener('click', async () => {
            unblockBtn.disabled = true;
            try {
              await unblockUser(blocked.id);
            } finally {
              unblockBtn.disabled = false;
            }
          });

          row.appendChild(userBtn);
          row.appendChild(unblockBtn);
          blocksListEl.appendChild(row);
        }
      }
    }
  }

  function renderUserProfileModal() {
    const user = state.viewedUserProfile;
    if (!user) return;

    const isSelf = state.currentUser && user.id === state.currentUser.id;
    const isContact = state.contactIds.has(user.id);
    const isBlocked = state.blockedIds.has(user.id);

    const avatarInner = userProfileAvatar?.querySelector('.avatar-content');
    renderAvatar(avatarInner, {
      avatarUrl: user.avatar_url,
      name: user.username,
      isGroup: false,
    });
    if (userProfileUsername) {
      userProfileUsername.textContent = `@${user.username || ''}`;
    }
    updateUserProfilePresence();
    if (userProfileDetailUsername) {
      userProfileDetailUsername.textContent = `@${user.username || ''}`;
    }
    if (userProfileDetailStatus) {
      userProfileDetailStatus.textContent = user.status || 'Статус не указан';
    }

    if (btnUserProfileChat) {
      btnUserProfileChat.disabled = Boolean(isSelf);
    }
    if (btnUserProfileContact) {
      btnUserProfileContact.style.display = isContact ? 'none' : '';
      btnUserProfileContact.disabled = Boolean(isSelf || isContact);
    }
    if (btnUserProfileBlock) {
      btnUserProfileBlock.disabled = Boolean(isSelf);
      btnUserProfileBlock.textContent = isBlocked ? 'РАЗБЛОКИРОВАТЬ' : 'БЛОК';
      btnUserProfileBlock.className = isBlocked ? 'btn btn-yellow btn-sm' : 'btn btn-red btn-sm';
    }
  }

  function renderChatList() {
    if (!chatListEl) return;

    if (chatListCount) {
      chatListCount.textContent = state.chats.length > 0 ? String(state.chats.length) : '';
    }

    const prevScrollTop = chatListEl.scrollTop;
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
      if (!isGroup && peer?.id) {
        itemBtn.dataset.userId = peer.id;
      }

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
      } else if (peer?.status) {
        subEl.textContent = peer.status;
      } else {
        subEl.dataset.presenceFallback = 'true';
        subEl.textContent = online ? 'Online' : 'Offline';
      }

      body.appendChild(topRow);
      body.appendChild(subEl);

      itemBtn.appendChild(avatarBox);
      itemBtn.appendChild(body);
      itemBtn.addEventListener('click', () => selectChat(chat.id));

      chatListEl.appendChild(itemBtn);
    }

    chatListEl.scrollTop = prevScrollTop;
  }

  function renderActiveChat() {
    const chat = getActiveChat();
    if (!chat) {
      if (chatPaneEmpty) chatPaneEmpty.classList.remove('is-hidden');
      if (chatPaneActive) chatPaneActive.classList.remove('is-visible');
      chatView.clear();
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
        inlineDot.className = 'inline-dot';

        const stateLabel = document.createElement('span');
        stateLabel.className = 'chat-header-presence-text';

        chatHeaderSub.appendChild(inlineDot);
        chatHeaderSub.appendChild(stateLabel);

        applyPresenceToIndicators({
          dotEl: chatHeaderDot,
          inlineDotEl: inlineDot,
          textEl: stateLabel,
          online,
        });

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
    if (btnChatHeaderGroup) {
      btnChatHeaderGroup.hidden = !isGroup;
    }

    chatView.openChat(chat);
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
        syncPresenceSubscriptions();
        renderChatList();
        renderActiveChat();
      }
    }
  }

  function selectChat(chatId) {
    if (state.activeChatId === chatId) return;
    state.activeChatId = chatId;
    if (chatListEl) {
      const items = chatListEl.querySelectorAll('.chat-item');
      for (const item of items) {
        item.classList.toggle('is-active', item.dataset.chatId === chatId);
      }
    }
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
    syncPresenceSubscriptions();
    renderChatList();
    renderActiveChat();
  }

  function removeChat(chatId) {
    if (!chatId) return;
    const existed = state.chats.some((c) => c.id === chatId);
    if (!existed && state.activeChatId !== chatId) return;
    state.chats = state.chats.filter((c) => c.id !== chatId);
    if (state.activeChatId === chatId) {
      state.activeChatId = null;
    }
    syncPresenceSubscriptions();
    renderChatList();
    renderActiveChat();
  }

  async function loadContactsAndBlocks({ silent = false } = {}) {
    if (!state.isActive) return;
    const epoch = state.sessionEpoch;
    state.contactsLoading = true;
    state.blocksLoading = true;

    if (!silent && contactsAlert) {
      contactsAlert.textContent = '';
      contactsAlert.classList.remove('is-visible');
    }
    if (!silent) {
      renderContactsModal();
    }

    const [contactsRes, blocksRes] = await Promise.allSettled([
      api.get('/contacts'),
      api.get('/blocks'),
    ]);

    if (!state.isActive || epoch !== state.sessionEpoch) return;

    state.contactsLoading = false;
    state.blocksLoading = false;
    const errors = [];

    if (contactsRes.status === 'fulfilled') {
      const items = Array.isArray(contactsRes.value?.items) ? contactsRes.value.items : [];
      state.contacts = items;
      state.contactIds = new Set(items.map((u) => u.id));
      state.contactsLoaded = true;
      groupView.syncContacts(state.contacts);
    } else {
      errors.push(formatApiError(contactsRes.reason, 'Не удалось загрузить контакты'));
    }

    if (blocksRes.status === 'fulfilled') {
      const items = Array.isArray(blocksRes.value?.items) ? blocksRes.value.items : [];
      state.blocks = items;
      state.blockedIds = new Set(items.map((u) => u.id));
      state.blocksLoaded = true;
      chatView.syncBlockedIds(state.blockedIds);
    } else {
      errors.push(formatApiError(blocksRes.reason, 'Не удалось загрузить чёрный список'));
    }

    if (!silent && errors.length > 0 && contactsAlert) {
      contactsAlert.textContent = errors.join('\n');
      contactsAlert.classList.add('is-visible');
    }

    syncPresenceSubscriptions();
    renderSearchResult();
    renderContactsModal();
    renderUserProfileModal();
  }

  async function openContactsModal() {
    openModal(modalContacts);
    await loadContactsAndBlocks({ silent: false });
  }

  async function openUserProfileModal(userOrId) {
    const initialUser = typeof userOrId === 'string' ? { id: userOrId, username: '...' } : userOrId;
    if (!initialUser?.id) return;

    if (userProfileAlert) {
      userProfileAlert.textContent = '';
      userProfileAlert.classList.remove('is-visible');
    }

    state.viewedUserProfile = initialUser;
    syncPresenceSubscriptions();
    renderUserProfileModal();
    openModal(modalUserProfile);

    const epoch = state.sessionEpoch;
    const targetId = initialUser.id;

    try {
      const tasks = [api.get(`/users/${encodeURIComponent(targetId)}`)];
      if (!state.contactsLoaded || !state.blocksLoaded) {
        tasks.push(loadContactsAndBlocks({ silent: true }));
      }
      const [freshUser] = await Promise.all(tasks);
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      if (state.viewedUserProfile?.id !== targetId) return;

      state.viewedUserProfile = freshUser;
      renderUserProfileModal();
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      if (state.viewedUserProfile?.id !== targetId) return;
      if (userProfileAlert) {
        userProfileAlert.textContent = formatApiError(err, 'Не удалось загрузить профиль пользователя');
        userProfileAlert.classList.add('is-visible');
      }
    }
  }

  async function addContact(userId) {
    if (!userId || !state.isActive) return;
    const epoch = state.sessionEpoch;
    try {
      const addedUser = await api.post('/contacts', { user_id: userId });
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      if (!state.contactIds.has(addedUser.id)) {
        state.contacts.push(addedUser);
        state.contactIds.add(addedUser.id);
        groupView.syncContacts(state.contacts);
      }

      syncPresenceSubscriptions();
      renderSearchResult();
      renderContactsModal();
      renderUserProfileModal();

      // F_Cont_3: adding a contact automatically creates a personal chat on backend
      loadChats();
      showToast(`Пользователь @${addedUser.username} добавлен в контакты`);
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      let msg = formatApiError(err, 'Не удалось добавить в контакты');
      if (err instanceof ApiError) {
        if (err.code === 'contact_limit_reached') {
          msg = 'Ошибка 409 (contact_limit_reached): В списке контактов уже 50 пользователей';
        } else if (err.code === 'service_unavailable') {
          msg = 'Ошибка 503 (service_unavailable): Сервис чатов недоступен, контакт не сохранён';
        } else if (
          err.code === 'validation_error' &&
          err.details?.some((d) => d?.reason === 'self_target')
        ) {
          msg = 'Нельзя добавить самого себя в контакты';
        }
      }
      showToast(msg, 'error');
    }
  }

  async function blockUser(userId) {
    if (!userId || !state.isActive) return;
    const epoch = state.sessionEpoch;
    try {
      await api.put(`/blocks/${encodeURIComponent(userId)}`);
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      state.blockedIds.add(userId);
      chatView.syncBlockedIds(state.blockedIds);
      if (!state.blocks.some((u) => u.id === userId)) {
        const knownUser =
          (state.viewedUserProfile?.id === userId ? state.viewedUserProfile : null) ||
          state.contacts.find((u) => u.id === userId) ||
          (state.searchResultUser?.id === userId ? state.searchResultUser : null) ||
          state.chats.find((c) => c.peer?.id === userId)?.peer;
        if (knownUser) {
          state.blocks.push(knownUser);
        }
      }

      // F_Block_6: blocking does not remove from contacts
      renderUserProfileModal();
      renderContactsModal();
      showToast('Пользователь заблокирован');
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      showToast(formatApiError(err, 'Не удалось заблокировать пользователя'), 'error');
    }
  }

  async function unblockUser(userId) {
    if (!userId || !state.isActive) return;
    const epoch = state.sessionEpoch;
    try {
      await api.delete(`/blocks/${encodeURIComponent(userId)}`);
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      state.blockedIds.delete(userId);
      state.blocks = state.blocks.filter((u) => u.id !== userId);
      chatView.syncBlockedIds(state.blockedIds);

      renderUserProfileModal();
      renderContactsModal();
      showToast('Пользователь разблокирован');
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      showToast(formatApiError(err, 'Не удалось разблокировать пользователя'), 'error');
    }
  }

  async function openPersonalChat(userId, { closeModalsOnSuccess = false } = {}) {
    if (!userId || !state.isActive) return;
    const epoch = state.sessionEpoch;
    try {
      const chat = await api.post('/chats/personal', { user_id: userId });
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      upsertChat(chat, { select: true });
      if (closeModalsOnSuccess) {
        closeAllModals();
      }
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      showToast(formatApiError(err, 'Не удалось открыть личный чат'), 'error');
    }
  }

  function clearSearch() {
    state.searchResultUser = null;
    if (inputSearch) inputSearch.value = '';
    if (btnSearchClear) btnSearchClear.classList.remove('is-visible');
    setSearchFeedback('');
    syncPresenceSubscriptions();
    renderSearchResult();
  }

  async function handleSearchSubmit(e) {
    e.preventDefault();
    const rawQuery = (inputSearch?.value || '').trim();
    state.searchResultUser = null;
    syncPresenceSubscriptions();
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
      syncPresenceSubscriptions();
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
    const titleLen = codePointLength(trimmedTitle);

    if (titleLen < 1 || titleLen > 20) {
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

  async function handleAvatarSelected(e) {
    const file = e.target?.files?.[0];
    if (!file) return;

    if (myProfileAvatarError) {
      myProfileAvatarError.textContent = '';
      myProfileAvatarError.classList.remove('is-visible');
    }

    const fileType = (file.type || '').toLowerCase();
    const isValidType = fileType
      ? ALLOWED_AVATAR_TYPES.has(fileType)
      : ALLOWED_AVATAR_EXT.test(file.name || '');

    if (!isValidType) {
      if (myProfileAvatarError) {
        myProfileAvatarError.textContent = 'Ошибка (avatar_format): Допустимы только файлы форматов JPG и PNG';
        myProfileAvatarError.classList.add('is-visible');
      }
      if (inputMyAvatar) inputMyAvatar.value = '';
      return;
    }

    if (file.size > MAX_AVATAR_BYTES) {
      if (myProfileAvatarError) {
        myProfileAvatarError.textContent = 'Ошибка (file_too_large): Размер аватара не должен превышать 5 МБ (5 242 880 байт)';
        myProfileAvatarError.classList.add('is-visible');
      }
      if (inputMyAvatar) inputMyAvatar.value = '';
      return;
    }

    const epoch = state.sessionEpoch;
    const formData = new FormData();
    formData.append('file', file);

    if (btnUploadAvatar) {
      btnUploadAvatar.disabled = true;
      btnUploadAvatar.textContent = 'ЗАГРУЗКА...';
    }

    try {
      const updatedUser = await api.put('/users/me/avatar', formData);
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      state.currentUser = updatedUser;
      setStoredUser(updatedUser);
      chatView.setCurrentUser(updatedUser);
      renderCurrentUser();
      showToast('Аватар обновлён');
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      let msg = formatApiError(err, 'Не удалось загрузить аватар');
      if (err instanceof ApiError) {
        if (err.status === 413 || err.code === 'file_too_large') {
          msg = 'Ошибка (file_too_large): Размер аватара превышает 5 МБ';
        } else if (err.code === 'validation_error') {
          msg = 'Ошибка (avatar_format): Допустимы только изображения JPG и PNG';
        }
      }
      if (myProfileAvatarError) {
        myProfileAvatarError.textContent = msg;
        myProfileAvatarError.classList.add('is-visible');
      }
    } finally {
      if (inputMyAvatar) inputMyAvatar.value = '';
      if (btnUploadAvatar) {
        btnUploadAvatar.disabled = false;
        btnUploadAvatar.textContent = 'ЗАГРУЗИТЬ АВАТАР (JPG/PNG ≤ 5 МБ)';
      }
    }
  }

  async function handleSaveMyProfile(e) {
    e.preventDefault();
    clearMyProfileErrors();

    const username = (inputMyUsername?.value || '').trim();
    const rawStatus = inputMyStatus?.value || '';

    let hasClientError = false;
    if (!username) {
      setMyFieldError(inputMyUsername, errMyUsername, 'Ошибка (username_required): Поле обязательно для заполнения');
      hasClientError = true;
    } else if (username.length < 3 || username.length > 12) {
      setMyFieldError(inputMyUsername, errMyUsername, 'Ошибка (username_length): Длина 3–12 символов; латиница, цифры, «_»');
      hasClientError = true;
    } else if (!USERNAME_PATTERN.test(username)) {
      setMyFieldError(inputMyUsername, errMyUsername, 'Ошибка (username_format): Допустимы только латиница, цифры, «_»');
      hasClientError = true;
    }

    if (codePointLength(rawStatus) > 20) {
      setMyFieldError(inputMyStatus, errMyStatus, 'Ошибка (status_length): Статус не должен превышать 20 символов');
      hasClientError = true;
    }

    if (hasClientError) return;

    const normalizedStatus = rawStatus.trim() === '' ? null : rawStatus;
    const epoch = state.sessionEpoch;

    if (btnSaveMyProfile) {
      btnSaveMyProfile.disabled = true;
      btnSaveMyProfile.textContent = 'СОХРАНЕНИЕ...';
    }

    try {
      const updatedUser = await api.patch('/users/me', {
        username,
        status: normalizedStatus,
      });
      if (!state.isActive || epoch !== state.sessionEpoch) return;

      state.currentUser = updatedUser;
      setStoredUser(updatedUser);
      chatView.setCurrentUser(updatedUser);
      renderCurrentUser();
      if (inputMyUsername) inputMyUsername.value = updatedUser.username || '';
      if (inputMyStatus) inputMyStatus.value = updatedUser.status || '';
      updateMyStatusCounter();
      showToast('Профиль сохранён');
    } catch (err) {
      if (!state.isActive || epoch !== state.sessionEpoch) return;
      if (err instanceof ApiError) {
        if (err.code === 'username_taken') {
          setMyFieldError(inputMyUsername, errMyUsername, 'Ошибка 409 (username_taken): Username уже используется');
          return;
        }
        if (err.code === 'validation_error') {
          let handled = false;
          for (const d of err.details || []) {
            if (d?.field === 'username' || String(d?.reason || '').startsWith('username_')) {
              setMyFieldError(inputMyUsername, errMyUsername, `Ошибка (${d.reason || 'validation_error'}): Некорректный username`);
              handled = true;
            } else if (d?.field === 'status' || d?.reason === 'status_length') {
              setMyFieldError(inputMyStatus, errMyStatus, 'Ошибка (status_length): Статус не должен превышать 20 символов');
              handled = true;
            }
          }
          if (handled) return;
        }
      }
      if (myProfileAlert) {
        myProfileAlert.textContent = formatApiError(err, 'Не удалось сохранить профиль');
        myProfileAlert.classList.add('is-visible');
      }
    } finally {
      if (btnSaveMyProfile) {
        btnSaveMyProfile.disabled = false;
        btnSaveMyProfile.textContent = 'СОХРАНИТЬ';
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
        syncPresenceSubscriptions();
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
    btnSearchChat.addEventListener('click', async () => {
      if (!state.searchResultUser) return;
      btnSearchChat.disabled = true;
      try {
        await openPersonalChat(state.searchResultUser.id);
      } finally {
        if (state.searchResultUser) {
          const isSelf = state.currentUser && state.searchResultUser.id === state.currentUser.id;
          btnSearchChat.disabled = Boolean(isSelf);
        } else {
          btnSearchChat.disabled = false;
        }
      }
    });
  }

  if (btnSearchAddContact) {
    btnSearchAddContact.addEventListener('click', async () => {
      if (!state.searchResultUser) return;
      btnSearchAddContact.disabled = true;
      try {
        await addContact(state.searchResultUser.id);
      } finally {
        renderSearchResult();
      }
    });
  }

  if (searchResultTrigger) {
    const handleOpenSearchProfile = () => {
      if (state.searchResultUser) {
        openUserProfileModal(state.searchResultUser);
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
        openUserProfileModal(chat.peer);
      }
    });
  }

  if (btnChatHeaderGroup) {
    btnChatHeaderGroup.addEventListener('click', () => {
      const chat = getActiveChat();
      if (chat?.type === 'group') {
        groupView.open(chat);
      }
    });
  }

  if (btnOpenContacts) {
    btnOpenContacts.addEventListener('click', openContactsModal);
  }

  if (btnUserProfileChat) {
    btnUserProfileChat.addEventListener('click', async () => {
      const user = state.viewedUserProfile;
      if (!user) return;
      btnUserProfileChat.disabled = true;
      try {
        await openPersonalChat(user.id, { closeModalsOnSuccess: true });
      } finally {
        renderUserProfileModal();
      }
    });
  }

  if (btnUserProfileContact) {
    btnUserProfileContact.addEventListener('click', async () => {
      const user = state.viewedUserProfile;
      if (!user) return;
      btnUserProfileContact.disabled = true;
      try {
        await addContact(user.id);
      } finally {
        renderUserProfileModal();
      }
    });
  }

  if (btnUserProfileBlock) {
    btnUserProfileBlock.addEventListener('click', async () => {
      const user = state.viewedUserProfile;
      if (!user) return;
      btnUserProfileBlock.disabled = true;
      try {
        if (state.blockedIds.has(user.id)) {
          await unblockUser(user.id);
        } else {
          await blockUser(user.id);
        }
      } finally {
        renderUserProfileModal();
      }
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
    btnMyProfile.addEventListener('click', openMyProfileModal);
  }

  if (btnUploadAvatar && inputMyAvatar) {
    btnUploadAvatar.addEventListener('click', () => {
      inputMyAvatar.click();
    });
    inputMyAvatar.addEventListener('change', handleAvatarSelected);
  }

  if (inputMyUsername) {
    inputMyUsername.addEventListener('input', () => {
      if (errMyUsername?.classList.contains('is-visible')) {
        errMyUsername.textContent = '';
        errMyUsername.classList.remove('is-visible');
        inputMyUsername.classList.remove('has-error');
        inputMyUsername.removeAttribute('aria-invalid');
      }
    });
  }

  if (inputMyStatus) {
    inputMyStatus.addEventListener('input', () => {
      updateMyStatusCounter();
      if (errMyStatus?.classList.contains('is-visible')) {
        errMyStatus.textContent = '';
        errMyStatus.classList.remove('is-visible');
        inputMyStatus.classList.remove('has-error');
        inputMyStatus.removeAttribute('aria-invalid');
      }
    });
  }

  if (formMyProfile) {
    formMyProfile.addEventListener('submit', handleSaveMyProfile);
  }

  bindModalDismiss(modalMyProfile, btnCloseMyProfile);
  bindModalDismiss(modalCreateGroup, btnCloseCreateGroup, btnCancelCreateGroup);
  bindModalDismiss(modalContacts, btnCloseContacts);
  bindModalDismiss(modalUserProfile, btnCloseUserProfile);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (document.querySelector('dialog[open]')) {
        return;
      }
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
    chatView.activate(user, state.blockedIds);
    groupView.activate(user);
    renderCurrentUser();

    if (!wasActive) {
      state.sessionEpoch += 1;
      for (const unsub of state.wsUnsubscribers) {
        unsub();
      }
      state.wsUnsubscribers = [
        wsClient.on('status_snapshot', handleStatusSnapshot),
        wsClient.on('status_changed', handleStatusChanged),
      ];
      renderActiveChat();
      loadChats();
      loadContactsAndBlocks({ silent: true });
    } else {
      renderSearchResult();
      renderChatList();
      renderActiveChat();
    }
  }

  function deactivate() {
    state.isActive = false;
    state.sessionEpoch += 1;
    for (const unsub of state.wsUnsubscribers) {
      unsub();
    }
    state.wsUnsubscribers = [];
    state.currentUser = null;
    state.chats = [];
    state.chatsLoading = false;
    state.chatsError = null;
    state.activeChatId = null;
    state.contacts = [];
    state.contactIds.clear();
    state.contactsLoaded = false;
    state.contactsLoading = false;
    state.blocks = [];
    state.blockedIds.clear();
    state.blocksLoaded = false;
    state.blocksLoading = false;
    state.viewedUserProfile = null;
    state.onlineStatuses.clear();
    state.activePresenceSubscriptions.clear();
    clearSearch();
    closeAllModals();
    chatView.deactivate();
    groupView.deactivate();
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
