/**
 * Kokogram Group Chat Management Controller (HLD §1.5, §4.2–4.4, §6 p. 42; FS F_Group_3–16, 18–23)
 *
 * Manages:
 *  - Native <dialog> modal «Управление группой» + confirmation <dialog> for leave/delete.
 *  - Editing group title (PATCH /chats/{chat_id}, 1–20 code points) and avatar (PUT /chats/{chat_id}/avatar, JPG/PNG <= 5 MiB) for owner/admin.
 *  - Viewing members list (GET /chats/{chat_id}/members) with role badges (OWNER / ADMIN / MEMBER).
 *  - Adding members from own contacts (POST /chats/{chat_id}/members) available to any group member.
 *  - Role promotion/demotion (PATCH /chats/{chat_id}/members/{user_id}) and kick (DELETE /chats/{chat_id}/members/{user_id}) per role matrix.
 *  - Leaving group (DELETE /chats/{chat_id}/members/me) and deleting group (DELETE /chats/{chat_id}, owner only).
 *  - Real-time WebSocket subscriptions for chat_created, chat_updated, chat_deleted, chat_member_added, chat_member_removed, chat_role_changed.
 */

import { ApiError, api } from '../api.js';
import { codePointLength } from '../formatting.js';
import { formatApiError, renderAvatar } from '../utils.js';
import { wsClient } from '../ws.js';

export const MAX_GROUP_TITLE_LENGTH = 20;
export const MAX_GROUP_AVATAR_BYTES = 5 * 1024 * 1024; // 5 242 880 bytes (NF_Units_1)
export const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png']);
export const ALLOWED_AVATAR_EXT = /\.(jpe?g|png)$/i;

const ROLE_ORDER = Object.freeze({
  owner: 0,
  admin: 1,
  member: 2,
});

const ROLE_LABELS = Object.freeze({
  owner: 'OWNER',
  admin: 'ADMIN',
  member: 'MEMBER',
});

/* ==========================================================================
   Pure Domain & Validation Helpers (match backend RolePolicy)
   ========================================================================== */

export function canEditGroup(role) {
  return role === 'owner' || role === 'admin';
}

export function canDeleteGroup(role) {
  return role === 'owner';
}

export function canChangeRole(actorRole, targetRole, isSelf = false) {
  if (isSelf) return false;
  return actorRole === 'owner' && (targetRole === 'admin' || targetRole === 'member');
}

export function canRemoveMember(actorRole, targetRole, isSelf = false) {
  if (isSelf) return false;
  if (actorRole === 'owner') {
    return targetRole === 'admin' || targetRole === 'member';
  }
  if (actorRole === 'admin') {
    return targetRole === 'member';
  }
  return false;
}

export function validateGroupTitle(rawTitle) {
  const str = typeof rawTitle === 'string' ? rawTitle : '';
  const trimmed = str.trim();
  const len = codePointLength(trimmed);
  if (len < 1 || len > MAX_GROUP_TITLE_LENGTH) {
    return {
      valid: false,
      reason: 'title_length',
      message: 'Ошибка (title_length): Название группы должно содержать от 1 до 20 символов',
    };
  }
  return { valid: true, title: trimmed };
}

export function validateGroupAvatarFile(file) {
  if (!file) {
    return {
      valid: false,
      code: 'avatar_format',
      message: 'Ошибка (avatar_format): Выберите файл изображения JPG или PNG',
    };
  }

  const fileType = (file.type || '').toLowerCase();
  const isValidType = fileType
    ? ALLOWED_AVATAR_TYPES.has(fileType)
    : ALLOWED_AVATAR_EXT.test(file.name || '');

  if (!isValidType) {
    return {
      valid: false,
      code: 'avatar_format',
      message: 'Ошибка (avatar_format): Допустимы только файлы форматов JPG и PNG',
    };
  }

  if (Number.isFinite(file.size) && file.size > MAX_GROUP_AVATAR_BYTES) {
    return {
      valid: false,
      code: 'file_too_large',
      message: 'Ошибка (file_too_large): Размер аватара не должен превышать 5 МБ (5 242 880 байт)',
    };
  }

  return { valid: true };
}

export function sortGroupMembers(members) {
  if (!Array.isArray(members)) return [];
  return [...members].sort((a, b) => {
    const rankA = ROLE_ORDER[a?.role] ?? 99;
    const rankB = ROLE_ORDER[b?.role] ?? 99;
    if (rankA !== rankB) return rankA - rankB;

    const nameA = String(a?.user?.username || '');
    const nameB = String(b?.user?.username || '');
    const lowerCmp = nameA.toLowerCase().localeCompare(nameB.toLowerCase());
    if (lowerCmp !== 0) return lowerCmp;
    const exactCmp = nameA.localeCompare(nameB);
    if (exactCmp !== 0) return exactCmp;

    return String(a?.user?.id || '').localeCompare(String(b?.user?.id || ''));
  });
}

export function filterAvailableContacts(contacts, members) {
  if (!Array.isArray(contacts) || contacts.length === 0) return [];
  const memberIds = new Set(
    (Array.isArray(members) ? members : []).map((m) => m?.user?.id).filter(Boolean),
  );
  return contacts
    .filter((c) => c?.id && !memberIds.has(c.id))
    .sort((a, b) => String(a.username || '').localeCompare(String(b.username || ''), 'ru'));
}

/* ==========================================================================
   Dialog Utility Helpers
   ========================================================================== */

function isPointerOutsideDialog(e, dialogEl) {
  if (!dialogEl) return false;
  const rect = dialogEl.getBoundingClientRect();
  return (
    e.clientX < rect.left ||
    e.clientX > rect.right ||
    e.clientY < rect.top ||
    e.clientY > rect.bottom
  );
}

function attachLightDismissFallback(dialogEl) {
  if (!dialogEl) return;
  if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
    return;
  }
  let pressedOutside = false;
  dialogEl.addEventListener('pointerdown', (e) => {
    pressedOutside = isPointerOutsideDialog(e, dialogEl);
  });
  dialogEl.addEventListener('pointerup', (e) => {
    if (pressedOutside && isPointerOutsideDialog(e, dialogEl) && dialogEl.open) {
      dialogEl.close('');
    }
    pressedOutside = false;
  });
}

function stopEscapePropagation(dialogEl) {
  if (!dialogEl) return;
  dialogEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
    }
  });
}

/* ==========================================================================
   Group Management Controller
   ========================================================================== */

export function initGroupView({
  getCurrentUser,
  getChats,
  getChatById,
  getContacts,
  refreshContacts,
  onChatUpdated,
  onChatRemoved,
  onOpenUserProfile,
  onToast,
  onBeforeOpen,
} = {}) {
  const manageDialog = document.getElementById('modal-group-manage');
  const btnCloseManage = document.getElementById('btn-close-group-manage');
  const manageAlertEl = document.getElementById('group-manage-alert');

  const avatarEl = document.getElementById('group-manage-avatar');
  const editControlsEl = document.getElementById('group-edit-controls');
  const formTitleEl = document.getElementById('form-group-title');
  const inputTitleEl = document.getElementById('input-group-manage-title');
  const titleCounterEl = document.getElementById('group-manage-title-counter');
  const btnSaveTitleEl = document.getElementById('btn-save-group-title');
  const errTitleEl = document.getElementById('err-group-manage-title');

  const inputAvatarEl = document.getElementById('input-group-avatar');
  const btnUploadAvatarEl = document.getElementById('btn-upload-group-avatar');
  const avatarErrorEl = document.getElementById('group-avatar-error');

  const readonlyInfoEl = document.getElementById('group-readonly-info');
  const readonlyTitleEl = document.getElementById('group-readonly-title');
  const readonlyRoleEl = document.getElementById('group-readonly-role');

  const formAddMemberEl = document.getElementById('form-group-add-member');
  const selectAddContactEl = document.getElementById('select-group-add-contact');
  const btnAddMemberEl = document.getElementById('btn-group-add-member');
  const errAddMemberEl = document.getElementById('err-group-add-member');

  const membersCountEl = document.getElementById('group-members-count');
  const membersListEl = document.getElementById('group-members-list');

  const btnLeaveEl = document.getElementById('btn-group-leave');
  const btnDeleteEl = document.getElementById('btn-group-delete');

  const confirmDialog = document.getElementById('modal-group-confirm');
  const btnCloseConfirm = document.getElementById('btn-close-group-confirm');
  const confirmTitleEl = document.getElementById('modal-group-confirm-title');
  const confirmTextEl = document.getElementById('group-confirm-text');
  const btnConfirmCancel = document.getElementById('btn-group-confirm-cancel');
  const btnConfirmOk = document.getElementById('btn-group-confirm-ok');

  const state = {
    isActive: false,
    sessionEpoch: 0,
    modalEpoch: 0,
    isOpen: false,
    currentUser: null,
    chat: null,
    members: [],
    membersLoading: false,
    membersError: null,
    contacts: [],
    pendingMemberActions: new Set(),
    savingTitle: false,
    uploadingAvatar: false,
    addingMember: false,
    leavingOrDeleting: false,
    pendingConfirmAction: null,
    wsUnsubscribers: [],
    chatSeqMap: new Map(),
    locallyRemovedChatIds: new Set(),
  };

  /* ==========================================================================
     Internal State & Error Helpers
     ========================================================================== */

  function resolveCurrentUser() {
    return (typeof getCurrentUser === 'function' ? getCurrentUser() : null) || state.currentUser;
  }

  function resolveContacts() {
    if (typeof getContacts === 'function') {
      const list = getContacts();
      if (Array.isArray(list)) return list;
    }
    return state.contacts;
  }

  function bumpChatSeq(chatId) {
    const next = (state.chatSeqMap.get(chatId) || 0) + 1;
    state.chatSeqMap.set(chatId, next);
    return next;
  }

  function markLocallyRemoved(chatId) {
    if (!chatId) return;
    state.locallyRemovedChatIds.add(chatId);
    setTimeout(() => {
      state.locallyRemovedChatIds.delete(chatId);
    }, 10_000);
  }

  function notify(message, variant = 'info') {
    if (typeof onToast === 'function') {
      onToast(message, variant);
    }
  }

  function setAlert(message) {
    if (!manageAlertEl) return;
    if (!message) {
      manageAlertEl.textContent = '';
      manageAlertEl.classList.remove('is-visible', 'is-warning');
      return;
    }
    manageAlertEl.textContent = message;
    manageAlertEl.classList.add('is-visible');
  }

  function clearTitleError() {
    if (errTitleEl) {
      errTitleEl.textContent = '';
      errTitleEl.classList.remove('is-visible');
    }
    if (inputTitleEl) {
      inputTitleEl.classList.remove('has-error');
      inputTitleEl.removeAttribute('aria-invalid');
    }
  }

  function setTitleError(message) {
    if (inputTitleEl) {
      inputTitleEl.classList.add('has-error');
      inputTitleEl.setAttribute('aria-invalid', 'true');
    }
    if (errTitleEl) {
      errTitleEl.textContent = message;
      errTitleEl.classList.add('is-visible');
    }
  }

  function setAvatarError(message) {
    if (!avatarErrorEl) return;
    if (!message) {
      avatarErrorEl.textContent = '';
      avatarErrorEl.classList.remove('is-visible');
      return;
    }
    avatarErrorEl.textContent = message;
    avatarErrorEl.classList.add('is-visible');
  }

  function clearAddMemberError() {
    if (errAddMemberEl) {
      errAddMemberEl.textContent = '';
      errAddMemberEl.classList.remove('is-visible');
    }
    if (selectAddContactEl) {
      selectAddContactEl.classList.remove('has-error');
      selectAddContactEl.removeAttribute('aria-invalid');
    }
  }

  function setAddMemberError(message) {
    if (selectAddContactEl) {
      selectAddContactEl.classList.add('has-error');
      selectAddContactEl.setAttribute('aria-invalid', 'true');
    }
    if (errAddMemberEl) {
      errAddMemberEl.textContent = message;
      errAddMemberEl.classList.add('is-visible');
    }
  }

  function updateTitleCounter() {
    if (!titleCounterEl || !inputTitleEl) return;
    const len = codePointLength(inputTitleEl.value);
    titleCounterEl.textContent = `${len} / ${MAX_GROUP_TITLE_LENGTH}`;
    titleCounterEl.classList.toggle('is-limit', len === MAX_GROUP_TITLE_LENGTH);
    titleCounterEl.classList.toggle('is-over', len > MAX_GROUP_TITLE_LENGTH);
  }

  function resetModalState() {
    state.modalEpoch += 1;
    state.isOpen = false;
    state.chat = null;
    state.members = [];
    state.membersLoading = false;
    state.membersError = null;
    state.pendingMemberActions.clear();
    state.savingTitle = false;
    state.uploadingAvatar = false;
    state.addingMember = false;
    state.leavingOrDeleting = false;
    state.pendingConfirmAction = null;
    setAlert('');
    clearTitleError();
    setAvatarError('');
    clearAddMemberError();
    if (inputAvatarEl) {
      inputAvatarEl.value = '';
    }
  }

  function closeConfirmDialog() {
    state.pendingConfirmAction = null;
    if (confirmDialog?.open) {
      confirmDialog.returnValue = '';
      confirmDialog.close('');
    }
  }

  function close() {
    closeConfirmDialog();
    if (manageDialog?.open) {
      manageDialog.close('');
    } else if (state.isOpen) {
      resetModalState();
    }
  }

  /* ==========================================================================
     Rendering (Strictly without innerHTML)
     ========================================================================== */

  function renderProfileHeader({ syncTitleInput = false } = {}) {
    const chat = state.chat;
    if (!chat) return;

    const myRole = chat.my_role || 'member';
    const editable = canEditGroup(myRole);

    renderAvatar(avatarEl, {
      avatarUrl: chat.avatar_url,
      name: chat.title || 'Группа',
      isGroup: true,
    });

    if (editControlsEl) {
      editControlsEl.hidden = !editable;
    }
    if (readonlyInfoEl) {
      readonlyInfoEl.hidden = editable;
    }

    if (editable) {
      if (syncTitleInput && inputTitleEl) {
        inputTitleEl.value = chat.title || '';
      }
      updateTitleCounter();
      if (btnSaveTitleEl) {
        btnSaveTitleEl.disabled = state.savingTitle || state.leavingOrDeleting;
        btnSaveTitleEl.textContent = state.savingTitle ? '...' : 'OK';
      }
      if (btnUploadAvatarEl) {
        btnUploadAvatarEl.disabled = state.uploadingAvatar || state.leavingOrDeleting;
        btnUploadAvatarEl.textContent = state.uploadingAvatar
          ? 'ЗАГРУЗКА...'
          : 'ЗАГРУЗИТЬ АВАТАР (JPG/PNG ≤ 5 МБ)';
      }
    } else {
      if (readonlyTitleEl) {
        readonlyTitleEl.textContent = chat.title || 'Без названия';
      }
      if (readonlyRoleEl) {
        readonlyRoleEl.textContent = ROLE_LABELS[myRole] || String(myRole).toUpperCase();
        readonlyRoleEl.className = `role-badge is-${myRole}`;
      }
    }
  }

  function renderContactsSelect() {
    if (!selectAddContactEl) return;
    const prevValue = selectAddContactEl.value;
    const allContacts = resolveContacts();
    const available = filterAvailableContacts(allContacts, state.members);

    selectAddContactEl.textContent = '';

    if (available.length === 0) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent =
        allContacts.length === 0
          ? 'Нет контактов — сначала добавьте пользователя в контакты'
          : 'Все контакты уже в группе';
      selectAddContactEl.appendChild(placeholder);
      selectAddContactEl.disabled = true;
      if (btnAddMemberEl) {
        btnAddMemberEl.disabled = true;
      }
      return;
    }

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Выберите контакт...';
    selectAddContactEl.appendChild(placeholder);

    for (const contact of available) {
      const opt = document.createElement('option');
      opt.value = contact.id;
      opt.textContent = `@${contact.username} (в контактах)`;
      selectAddContactEl.appendChild(opt);
    }

    if (prevValue && available.some((c) => c.id === prevValue)) {
      selectAddContactEl.value = prevValue;
    }

    const busy = state.addingMember || state.leavingOrDeleting;
    selectAddContactEl.disabled = busy;
    if (btnAddMemberEl) {
      btnAddMemberEl.disabled = busy;
      btnAddMemberEl.textContent = state.addingMember ? '...' : '+';
    }
  }

  function renderMembersList() {
    const chat = state.chat;
    const myRole = chat?.my_role || 'member';
    const currentUser = resolveCurrentUser();
    const sorted = sortGroupMembers(state.members);

    if (membersCountEl) {
      membersCountEl.textContent = String(sorted.length);
    }

    if (!membersListEl) return;
    membersListEl.textContent = '';

    if (state.membersLoading && sorted.length === 0) {
      const loadingEl = document.createElement('div');
      loadingEl.className = 'group-members-state';
      loadingEl.textContent = 'Загрузка участников...';
      membersListEl.appendChild(loadingEl);
      return;
    }

    if (state.membersError && sorted.length === 0) {
      const errWrap = document.createElement('div');
      errWrap.className = 'group-members-state is-error';

      const textEl = document.createElement('div');
      textEl.textContent = state.membersError;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-cyan btn-sm';
      retryBtn.textContent = 'Повторить';
      retryBtn.addEventListener('click', () => {
        if (state.chat?.id) {
          loadMembers(state.chat.id, state.modalEpoch, state.sessionEpoch);
        }
      });

      errWrap.appendChild(textEl);
      errWrap.appendChild(retryBtn);
      membersListEl.appendChild(errWrap);
      return;
    }

    if (sorted.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'group-members-state';
      emptyEl.textContent = 'Список участников пуст';
      membersListEl.appendChild(emptyEl);
      return;
    }

    const fragment = document.createDocumentFragment();

    for (const member of sorted) {
      const user = member?.user;
      if (!user?.id) continue;

      const isSelf = Boolean(currentUser && user.id === currentUser.id);
      const role = member.role || 'member';
      const isPending = state.pendingMemberActions.has(user.id) || state.leavingOrDeleting;

      const row = document.createElement('div');
      row.className = 'group-member-row';
      row.setAttribute('role', 'listitem');
      row.dataset.userId = user.id;

      const identity = document.createElement('div');
      identity.className = 'group-member-identity';

      const avatarBox = document.createElement('div');
      avatarBox.className = 'avatar-box avatar-sm is-pink';
      renderAvatar(avatarBox, {
        avatarUrl: user.avatar_url,
        name: user.username,
        isGroup: false,
      });

      const meta = document.createElement('div');
      meta.className = 'group-member-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'group-member-name';
      nameEl.textContent = isSelf ? `@${user.username} (вы)` : `@${user.username}`;
      nameEl.title = `@${user.username}`;

      const badge = document.createElement('span');
      badge.className = `role-badge is-${role}`;
      badge.textContent = ROLE_LABELS[role] || String(role).toUpperCase();

      meta.appendChild(nameEl);
      meta.appendChild(badge);

      if (!isSelf && typeof onOpenUserProfile === 'function') {
        const userBtn = document.createElement('button');
        userBtn.type = 'button';
        userBtn.className = 'group-member-user-btn';
        userBtn.title = `Открыть профиль @${user.username}`;
        userBtn.addEventListener('click', () => {
          close();
          onOpenUserProfile(user);
        });
        userBtn.appendChild(avatarBox);
        userBtn.appendChild(meta);
        identity.appendChild(userBtn);
      } else {
        identity.appendChild(avatarBox);
        identity.appendChild(meta);
      }

      row.appendChild(identity);

      const allowRoleChange = canChangeRole(myRole, role, isSelf);
      const allowRemove = canRemoveMember(myRole, role, isSelf);

      if (allowRoleChange || allowRemove) {
        const actions = document.createElement('div');
        actions.className = 'group-member-actions';

        if (allowRoleChange) {
          const nextRole = role === 'admin' ? 'member' : 'admin';
          const roleBtn = document.createElement('button');
          roleBtn.type = 'button';
          roleBtn.className = 'btn btn-cyan btn-sm';
          roleBtn.disabled = isPending;
          roleBtn.textContent = role === 'admin' ? 'СНЯТЬ' : 'АДМИН';
          roleBtn.title =
            role === 'admin'
              ? `Снять права администратора с @${user.username}`
              : `Назначить @${user.username} администратором`;
          roleBtn.addEventListener('click', () => handleChangeMemberRole(user, nextRole));
          actions.appendChild(roleBtn);
        }

        if (allowRemove) {
          const kickBtn = document.createElement('button');
          kickBtn.type = 'button';
          kickBtn.className = 'btn btn-red btn-sm';
          kickBtn.disabled = isPending;
          kickBtn.textContent = 'УДАЛИТЬ';
          kickBtn.title = `Удалить @${user.username} из группы`;
          kickBtn.addEventListener('click', () => handleRemoveMember(user));
          actions.appendChild(kickBtn);
        }

        row.appendChild(actions);
      }

      fragment.appendChild(row);
    }

    membersListEl.appendChild(fragment);
  }

  function renderFooterActions() {
    const myRole = state.chat?.my_role || 'member';
    const showDelete = canDeleteGroup(myRole);

    if (btnLeaveEl) {
      btnLeaveEl.disabled = state.leavingOrDeleting;
      btnLeaveEl.textContent =
        state.leavingOrDeleting && state.pendingConfirmAction === 'leave' ? 'ВЫХОД...' : 'ПОКИНУТЬ';
    }
    if (btnDeleteEl) {
      btnDeleteEl.hidden = !showDelete;
      btnDeleteEl.disabled = state.leavingOrDeleting;
      btnDeleteEl.textContent =
        state.leavingOrDeleting && state.pendingConfirmAction === 'delete'
          ? 'УДАЛЕНИЕ...'
          : 'УДАЛИТЬ ГРУППУ';
    }
  }

  function renderAll({ syncTitleInput = false } = {}) {
    if (!state.isOpen || !state.chat) return;
    renderProfileHeader({ syncTitleInput });
    renderContactsSelect();
    renderMembersList();
    renderFooterActions();
  }

  /* ==========================================================================
     REST API Operations
     ========================================================================== */

  async function loadMembers(chatId, openEpoch, sessEpoch, { silent = false } = {}) {
    if (!chatId || !state.isActive) return;

    if (!silent) {
      state.membersLoading = true;
      state.membersError = null;
      renderMembersList();
    }

    try {
      const response = await api.get(`/chats/${encodeURIComponent(chatId)}/members`);
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      const items = Array.isArray(response?.items) ? response.items : [];
      state.members = items;
      state.membersLoading = false;
      state.membersError = null;

      // Sync my_role from authoritative member list if it drifted
      const currentUser = resolveCurrentUser();
      if (currentUser?.id) {
        const selfMember = items.find((m) => m?.user?.id === currentUser.id);
        if (selfMember?.role && selfMember.role !== state.chat.my_role) {
          state.chat = { ...state.chat, my_role: selfMember.role };
          onChatUpdated?.(state.chat);
        }
      }

      renderAll({ syncTitleInput: false });
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      state.membersLoading = false;
      if (err instanceof ApiError && (err.code === 'not_member' || err.code === 'not_found')) {
        close();
        onChatRemoved?.(chatId);
        notify('Групповой чат больше недоступен', 'error');
        return;
      }

      if (!silent) {
        state.membersError = formatApiError(err, 'Не удалось загрузить список участников');
        renderMembersList();
      }
    }
  }

  async function handleSaveTitleSubmit(e) {
    e.preventDefault();
    if (!state.isActive || !state.isOpen || !state.chat || state.savingTitle) return;
    if (!canEditGroup(state.chat.my_role)) return;

    clearTitleError();
    setAlert('');

    const check = validateGroupTitle(inputTitleEl?.value || '');
    if (!check.valid) {
      setTitleError(check.message);
      inputTitleEl?.focus();
      return;
    }

    const chatId = state.chat.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    state.savingTitle = true;
    renderProfileHeader();

    try {
      const updatedChat = await api.patch(`/chats/${encodeURIComponent(chatId)}`, {
        title: check.title,
      });
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      state.chat = updatedChat;
      onChatUpdated?.(updatedChat);
      renderProfileHeader({ syncTitleInput: true });
      notify(`Название группы изменено на «${updatedChat.title}»`);
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      if (err instanceof ApiError) {
        if (err.code === 'validation_error') {
          setTitleError(
            'Ошибка (title_length): Название группы должно содержать от 1 до 20 символов',
          );
          inputTitleEl?.focus();
          return;
        }
        if (err.code === 'forbidden') {
          setAlert('Ошибка 403 (forbidden): Недостаточно прав для изменения названия группы');
          return;
        }
        if (err.code === 'not_found') {
          close();
          onChatRemoved?.(chatId);
          notify('Групповой чат не найден', 'error');
          return;
        }
      }
      setAlert(formatApiError(err, 'Не удалось изменить название группы'));
    } finally {
      if (openEpoch === state.modalEpoch && sessEpoch === state.sessionEpoch) {
        state.savingTitle = false;
        renderProfileHeader();
      }
    }
  }

  async function handleAvatarSelected(e) {
    const file = e.target?.files?.[0];
    if (!file) return;

    if (!state.isActive || !state.isOpen || !state.chat || state.uploadingAvatar) {
      if (inputAvatarEl) inputAvatarEl.value = '';
      return;
    }
    if (!canEditGroup(state.chat.my_role)) {
      if (inputAvatarEl) inputAvatarEl.value = '';
      return;
    }

    setAvatarError('');
    setAlert('');

    const check = validateGroupAvatarFile(file);
    if (!check.valid) {
      setAvatarError(check.message);
      if (inputAvatarEl) inputAvatarEl.value = '';
      return;
    }

    const chatId = state.chat.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;
    const formData = new FormData();
    formData.append('file', file);

    state.uploadingAvatar = true;
    renderProfileHeader();

    try {
      const updatedChat = await api.put(`/chats/${encodeURIComponent(chatId)}/avatar`, formData);
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      state.chat = updatedChat;
      onChatUpdated?.(updatedChat);
      renderProfileHeader();
      notify('Аватар группы обновлён');
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      if (err instanceof ApiError) {
        if (err.status === 413 || err.code === 'file_too_large') {
          setAvatarError(
            'Ошибка (file_too_large): Размер аватара не должен превышать 5 МБ (5 242 880 байт)',
          );
          return;
        }
        if (err.code === 'validation_error') {
          setAvatarError('Ошибка (avatar_format): Допустимы только изображения JPG и PNG');
          return;
        }
        if (err.code === 'forbidden') {
          setAvatarError('Ошибка 403 (forbidden): Недостаточно прав для изменения аватара группы');
          return;
        }
        if (err.code === 'not_found') {
          close();
          onChatRemoved?.(chatId);
          notify('Групповой чат не найден', 'error');
          return;
        }
      }
      setAvatarError(formatApiError(err, 'Не удалось загрузить аватар группы'));
    } finally {
      if (inputAvatarEl) inputAvatarEl.value = '';
      if (openEpoch === state.modalEpoch && sessEpoch === state.sessionEpoch) {
        state.uploadingAvatar = false;
        renderProfileHeader();
      }
    }
  }

  async function handleAddMemberSubmit(e) {
    e.preventDefault();
    if (!state.isActive || !state.isOpen || !state.chat || state.addingMember) return;

    clearAddMemberError();
    setAlert('');

    const targetUserId = (selectAddContactEl?.value || '').trim();
    if (!targetUserId) {
      setAddMemberError('Выберите контакт из списка');
      selectAddContactEl?.focus();
      return;
    }

    const chatId = state.chat.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    state.addingMember = true;
    renderContactsSelect();

    try {
      const addedMember = await api.post(`/chats/${encodeURIComponent(chatId)}/members`, {
        user_id: targetUserId,
      });
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      const addedId = addedMember?.user?.id;
      if (addedId) {
        const idx = state.members.findIndex((m) => m?.user?.id === addedId);
        if (idx >= 0) {
          state.members[idx] = addedMember;
        } else {
          state.members.push(addedMember);
        }
      }

      if (selectAddContactEl) {
        selectAddContactEl.value = '';
      }
      renderMembersList();
      renderContactsSelect();
      notify(`Пользователь @${addedMember?.user?.username || ''} добавлен в группу`);
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      if (err instanceof ApiError) {
        if (err.code === 'not_a_contact') {
          setAddMemberError('Ошибка 422 (not_a_contact): Пользователя нет в вашем списке контактов');
          selectAddContactEl?.focus();
          return;
        }
        if (err.code === 'already_member') {
          setAddMemberError('Ошибка 409 (already_member): Пользователь уже состоит в группе');
          loadMembers(chatId, openEpoch, sessEpoch, { silent: true });
          return;
        }
        if (err.code === 'not_member') {
          close();
          onChatRemoved?.(chatId);
          notify('Ошибка 403 (not_member): Вы больше не являетесь участником группы', 'error');
          return;
        }
        if (err.code === 'not_found') {
          setAddMemberError('Ошибка 404 (not_found): Пользователь или группа не найдены');
          return;
        }
      }
      setAddMemberError(formatApiError(err, 'Не удалось добавить участника'));
    } finally {
      if (openEpoch === state.modalEpoch && sessEpoch === state.sessionEpoch) {
        state.addingMember = false;
        renderContactsSelect();
      }
    }
  }

  async function handleChangeMemberRole(targetUser, nextRole) {
    if (!state.isActive || !state.isOpen || !state.chat || !targetUser?.id) return;
    if (state.pendingMemberActions.has(targetUser.id)) return;

    const chatId = state.chat.id;
    const targetId = targetUser.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    setAlert('');
    state.pendingMemberActions.add(targetId);
    renderMembersList();

    try {
      const updatedMember = await api.patch(
        `/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(targetId)}`,
        { role: nextRole },
      );
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      const idx = state.members.findIndex((m) => m?.user?.id === targetId);
      if (idx >= 0) {
        state.members[idx] = updatedMember;
      } else {
        state.members.push(updatedMember);
      }

      notify(
        nextRole === 'admin'
          ? `@${targetUser.username} назначен администратором`
          : `С @${targetUser.username} снята роль администратора`,
      );
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      if (err instanceof ApiError && err.code === 'forbidden') {
        setAlert('Ошибка 403 (forbidden): Недостаточно прав для изменения роли участника');
      } else if (err instanceof ApiError && err.code === 'not_found') {
        setAlert('Ошибка 404 (not_found): Участник или группа не найдены');
        loadMembers(chatId, openEpoch, sessEpoch, { silent: true });
      } else {
        setAlert(formatApiError(err, 'Не удалось изменить роль участника'));
      }
    } finally {
      state.pendingMemberActions.delete(targetId);
      if (openEpoch === state.modalEpoch && sessEpoch === state.sessionEpoch) {
        renderMembersList();
      }
    }
  }

  async function handleRemoveMember(targetUser) {
    if (!state.isActive || !state.isOpen || !state.chat || !targetUser?.id) return;
    if (state.pendingMemberActions.has(targetUser.id)) return;

    const chatId = state.chat.id;
    const targetId = targetUser.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    setAlert('');
    state.pendingMemberActions.add(targetId);
    renderMembersList();

    try {
      await api.delete(
        `/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(targetId)}`,
      );
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      state.members = state.members.filter((m) => m?.user?.id !== targetId);
      renderContactsSelect();
      notify(`Пользователь @${targetUser.username} удалён из группы`);
    } catch (err) {
      if (
        !state.isActive ||
        sessEpoch !== state.sessionEpoch ||
        openEpoch !== state.modalEpoch ||
        state.chat?.id !== chatId
      ) {
        return;
      }

      if (err instanceof ApiError && err.code === 'forbidden') {
        setAlert('Ошибка 403 (forbidden): Недостаточно прав для удаления этого участника');
      } else if (err instanceof ApiError && err.code === 'not_found') {
        setAlert('Ошибка 404 (not_found): Участник уже удалён или группа не найдена');
        loadMembers(chatId, openEpoch, sessEpoch, { silent: true });
      } else {
        setAlert(formatApiError(err, 'Не удалось удалить участника'));
      }
    } finally {
      state.pendingMemberActions.delete(targetId);
      if (openEpoch === state.modalEpoch && sessEpoch === state.sessionEpoch) {
        renderMembersList();
      }
    }
  }

  function openConfirm(action) {
    if (!state.isOpen || !state.chat || !confirmDialog || state.leavingOrDeleting) return;
    if (action === 'delete' && !canDeleteGroup(state.chat.my_role)) return;

    state.pendingConfirmAction = action;
    const title = state.chat.title || 'группу';

    if (action === 'delete') {
      if (confirmTitleEl) confirmTitleEl.textContent = 'УДАЛИТЬ ГРУППУ';
      if (confirmTextEl) {
        confirmTextEl.textContent = `Вы уверены, что хотите удалить группу «${title}»? Чат и вся его история исчезнут у всех участников.`;
      }
      if (btnConfirmOk) btnConfirmOk.textContent = 'УДАЛИТЬ';
    } else {
      if (confirmTitleEl) confirmTitleEl.textContent = 'ПОКИНУТЬ ГРУППУ';
      if (confirmTextEl) {
        if (state.chat.my_role === 'owner' && state.members.length === 1) {
          confirmTextEl.textContent = `Вы единственный участник группы «${title}». После выхода группа будет удалена.`;
        } else if (state.chat.my_role === 'owner' && state.members.length > 1) {
          confirmTextEl.textContent = `Вы владелец группы «${title}». При выходе роль owner перейдёт следующему администратору или участнику, а чат пропадёт из вашего списка.`;
        } else {
          confirmTextEl.textContent = `Вы уверены, что хотите покинуть группу «${title}»? Чат пропадёт из вашего списка чатов.`;
        }
      }
      if (btnConfirmOk) btnConfirmOk.textContent = 'ПОКИНУТЬ';
    }

    confirmDialog.returnValue = '';
    confirmDialog.showModal();
    btnConfirmCancel?.focus();
  }

  async function executeLeaveGroup() {
    if (!state.isActive || !state.isOpen || !state.chat || state.leavingOrDeleting) return;

    const chatId = state.chat.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    setAlert('');
    state.leavingOrDeleting = true;
    state.pendingConfirmAction = 'leave';
    markLocallyRemoved(chatId);
    renderFooterActions();

    try {
      await api.delete(`/chats/${encodeURIComponent(chatId)}/members/me`);
      if (!state.isActive || sessEpoch !== state.sessionEpoch) return;

      bumpChatSeq(chatId);
      if (openEpoch === state.modalEpoch) {
        close();
      }
      onChatRemoved?.(chatId);
      notify('Вы покинули группу');
    } catch (err) {
      if (!state.isActive || sessEpoch !== state.sessionEpoch) return;

      if (err instanceof ApiError && (err.code === 'not_member' || err.code === 'not_found')) {
        bumpChatSeq(chatId);
        if (openEpoch === state.modalEpoch) {
          close();
        }
        onChatRemoved?.(chatId);
        notify('Вы больше не состоите в этой группе');
        return;
      }

      state.locallyRemovedChatIds.delete(chatId);
      if (openEpoch === state.modalEpoch) {
        state.leavingOrDeleting = false;
        state.pendingConfirmAction = null;
        renderFooterActions();
        setAlert(formatApiError(err, 'Не удалось покинуть группу'));
      }
    }
  }

  async function executeDeleteGroup() {
    if (!state.isActive || !state.isOpen || !state.chat || state.leavingOrDeleting) return;
    if (!canDeleteGroup(state.chat.my_role)) return;

    const chatId = state.chat.id;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    setAlert('');
    state.leavingOrDeleting = true;
    state.pendingConfirmAction = 'delete';
    markLocallyRemoved(chatId);
    renderFooterActions();

    try {
      await api.delete(`/chats/${encodeURIComponent(chatId)}`);
      if (!state.isActive || sessEpoch !== state.sessionEpoch) return;

      bumpChatSeq(chatId);
      if (openEpoch === state.modalEpoch) {
        close();
      }
      onChatRemoved?.(chatId);
      notify('Группа удалена');
    } catch (err) {
      if (!state.isActive || sessEpoch !== state.sessionEpoch) return;

      if (err instanceof ApiError && err.code === 'not_found') {
        bumpChatSeq(chatId);
        if (openEpoch === state.modalEpoch) {
          close();
        }
        onChatRemoved?.(chatId);
        notify('Группа уже удалена');
        return;
      }

      state.locallyRemovedChatIds.delete(chatId);
      if (openEpoch === state.modalEpoch) {
        state.leavingOrDeleting = false;
        state.pendingConfirmAction = null;
        renderFooterActions();
        if (err instanceof ApiError && err.code === 'forbidden') {
          setAlert('Ошибка 403 (forbidden): Удалить группу может только владелец (owner)');
        } else {
          setAlert(formatApiError(err, 'Не удалось удалить группу'));
        }
      }
    }
  }

  /* ==========================================================================
     WebSocket Event Handlers (HLD §4.4)
     ========================================================================== */

  async function fetchAndApplyChat(chatId) {
    if (!chatId || !state.isActive) return;

    const sessEpoch = state.sessionEpoch;
    const seq = bumpChatSeq(chatId);

    try {
      const freshChat = await api.get(`/chats/${encodeURIComponent(chatId)}`);
      if (!state.isActive || sessEpoch !== state.sessionEpoch) return;
      if (state.chatSeqMap.get(chatId) !== seq) return;
      if (!freshChat?.id) return;

      onChatUpdated?.(freshChat);

      if (state.isOpen && state.chat?.id === chatId) {
        const prevTitle = state.chat.title || '';
        const isEditingTitle =
          typeof document !== 'undefined' &&
          document.activeElement === inputTitleEl &&
          inputTitleEl &&
          inputTitleEl.value !== prevTitle;

        state.chat = freshChat;
        renderProfileHeader({ syncTitleInput: !isEditingTitle });
        renderFooterActions();
      }
    } catch {
      // Ignore 404/403 if chat was deleted or user was removed before fetch finished
    }
  }

  function handleWsChatCreated(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    if (typeof chatId !== 'string' || !chatId) return;
    fetchAndApplyChat(chatId);
  }

  function handleWsChatUpdated(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    if (typeof chatId !== 'string' || !chatId) return;
    fetchAndApplyChat(chatId);
  }

  function handleWsChatDeleted(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    if (typeof chatId !== 'string' || !chatId) return;

    bumpChatSeq(chatId);
    const wasKnown =
      Boolean(typeof getChatById === 'function' && getChatById(chatId)) ||
      (state.isOpen && state.chat?.id === chatId);

    if (state.isOpen && state.chat?.id === chatId) {
      close();
    }
    onChatRemoved?.(chatId);

    if (wasKnown && !state.locallyRemovedChatIds.has(chatId)) {
      notify('Групповой чат был удалён');
    }
  }

  function handleWsChatMemberAdded(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    const userId = payload?.user_id;
    if (typeof chatId !== 'string' || !chatId) return;

    const currentUser = resolveCurrentUser();
    const knownChats = typeof getChats === 'function' ? getChats() : [];
    const hasChatInList =
      (typeof getChatById === 'function' && Boolean(getChatById(chatId))) ||
      (Array.isArray(knownChats) && knownChats.some((c) => c?.id === chatId));

    if ((currentUser?.id && userId === currentUser.id) || !hasChatInList) {
      fetchAndApplyChat(chatId);
    }

    if (state.isOpen && state.chat?.id === chatId) {
      loadMembers(chatId, state.modalEpoch, state.sessionEpoch, { silent: true });
    }
  }

  function handleWsChatMemberRemoved(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    const userId = payload?.user_id;
    if (typeof chatId !== 'string' || !chatId || typeof userId !== 'string' || !userId) return;

    const currentUser = resolveCurrentUser();
    if (currentUser?.id && userId === currentUser.id) {
      bumpChatSeq(chatId);
      const wasKnown =
        Boolean(typeof getChatById === 'function' && getChatById(chatId)) ||
        (state.isOpen && state.chat?.id === chatId);

      if (state.isOpen && state.chat?.id === chatId) {
        close();
      }
      onChatRemoved?.(chatId);

      if (wasKnown && !state.locallyRemovedChatIds.has(chatId)) {
        notify('Вы были удалены из группового чата');
      }
      return;
    }

    if (state.isOpen && state.chat?.id === chatId) {
      state.members = state.members.filter((m) => m?.user?.id !== userId);
      renderMembersList();
      renderContactsSelect();
      loadMembers(chatId, state.modalEpoch, state.sessionEpoch, { silent: true });
    }
  }

  function handleWsChatRoleChanged(payload) {
    if (!state.isActive) return;
    const chatId = payload?.chat_id;
    const userId = payload?.user_id;
    const role = payload?.role;
    if (
      typeof chatId !== 'string' ||
      !chatId ||
      typeof userId !== 'string' ||
      !userId ||
      typeof role !== 'string' ||
      !role
    ) {
      return;
    }

    const currentUser = resolveCurrentUser();
    const isSelf = Boolean(currentUser?.id && userId === currentUser.id);

    if (isSelf) {
      const existingChat = typeof getChatById === 'function' ? getChatById(chatId) : null;
      if (existingChat) {
        bumpChatSeq(chatId);
        onChatUpdated?.({ ...existingChat, my_role: role });
      } else {
        fetchAndApplyChat(chatId);
      }
    }

    if (state.isOpen && state.chat?.id === chatId) {
      let needSyncTitle = false;
      if (isSelf) {
        const wasEditable = canEditGroup(state.chat.my_role);
        state.chat = { ...state.chat, my_role: role };
        needSyncTitle = !wasEditable && canEditGroup(role);
        if (state.pendingConfirmAction === 'delete' && !canDeleteGroup(role)) {
          closeConfirmDialog();
        }
      }

      const idx = state.members.findIndex((m) => m?.user?.id === userId);
      if (idx >= 0) {
        state.members[idx] = { ...state.members[idx], role };
        renderAll({ syncTitleInput: needSyncTitle });
      } else {
        renderAll({ syncTitleInput: needSyncTitle });
        loadMembers(chatId, state.modalEpoch, state.sessionEpoch, { silent: true });
      }
    }
  }

  /* ==========================================================================
     Event Listeners
     ========================================================================== */

  attachLightDismissFallback(manageDialog);
  attachLightDismissFallback(confirmDialog);
  stopEscapePropagation(manageDialog);
  stopEscapePropagation(confirmDialog);

  if (manageDialog) {
    manageDialog.addEventListener('close', () => {
      closeConfirmDialog();
      resetModalState();
    });
  }

  if (btnCloseManage) {
    btnCloseManage.addEventListener('click', () => close());
  }

  if (btnCloseConfirm) {
    btnCloseConfirm.addEventListener('click', () => closeConfirmDialog());
  }

  if (confirmDialog) {
    confirmDialog.addEventListener('close', () => {
      const result = confirmDialog.returnValue;
      confirmDialog.returnValue = '';
      const action = state.pendingConfirmAction;
      state.pendingConfirmAction = null;

      if (result !== 'confirm' || !action) return;
      if (action === 'leave') {
        executeLeaveGroup();
      } else if (action === 'delete') {
        executeDeleteGroup();
      }
    });
  }

  if (formTitleEl) {
    formTitleEl.addEventListener('submit', handleSaveTitleSubmit);
  }

  if (inputTitleEl) {
    inputTitleEl.addEventListener('input', () => {
      updateTitleCounter();
      clearTitleError();
    });
  }

  if (btnUploadAvatarEl && inputAvatarEl) {
    btnUploadAvatarEl.addEventListener('click', () => {
      if (!state.chat || !canEditGroup(state.chat.my_role) || state.uploadingAvatar) return;
      inputAvatarEl.click();
    });
    inputAvatarEl.addEventListener('change', handleAvatarSelected);
  }

  if (formAddMemberEl) {
    formAddMemberEl.addEventListener('submit', handleAddMemberSubmit);
  }

  if (selectAddContactEl) {
    selectAddContactEl.addEventListener('change', () => {
      clearAddMemberError();
    });
  }

  if (btnLeaveEl) {
    btnLeaveEl.addEventListener('click', () => openConfirm('leave'));
  }

  if (btnDeleteEl) {
    btnDeleteEl.addEventListener('click', () => openConfirm('delete'));
  }

  /* ==========================================================================
     Public API
     ========================================================================== */

  function open(chat) {
    if (!state.isActive || !chat?.id || chat.type !== 'group' || !manageDialog) return;

    onBeforeOpen?.();
    closeConfirmDialog();

    state.modalEpoch += 1;
    const openEpoch = state.modalEpoch;
    const sessEpoch = state.sessionEpoch;

    state.isOpen = true;
    state.chat = { ...chat };
    state.members = [];
    state.membersLoading = true;
    state.membersError = null;
    state.pendingMemberActions.clear();
    state.savingTitle = false;
    state.uploadingAvatar = false;
    state.addingMember = false;
    state.leavingOrDeleting = false;
    state.pendingConfirmAction = null;

    setAlert('');
    clearTitleError();
    setAvatarError('');
    clearAddMemberError();
    if (inputAvatarEl) inputAvatarEl.value = '';

    renderAll({ syncTitleInput: true });

    if (!manageDialog.open) {
      manageDialog.showModal();
    }
    if (canEditGroup(chat.my_role) && inputTitleEl) {
      inputTitleEl.focus();
    }

    loadMembers(chat.id, openEpoch, sessEpoch);

    if (typeof refreshContacts === 'function') {
      Promise.resolve(refreshContacts())
        .then(() => {
          if (state.isActive && sessEpoch === state.sessionEpoch && openEpoch === state.modalEpoch) {
            renderContactsSelect();
          }
        })
        .catch(() => {});
    }
  }

  function syncContacts(contacts) {
    state.contacts = Array.isArray(contacts) ? contacts : [];
    if (state.isOpen) {
      renderContactsSelect();
    }
  }

  function activate(user) {
    const wasActive = state.isActive;
    if (!wasActive) {
      state.sessionEpoch += 1;
    }
    state.isActive = true;
    state.currentUser = user || null;

    for (const unsub of state.wsUnsubscribers) {
      unsub();
    }
    state.wsUnsubscribers = [
      wsClient.on('chat_created', handleWsChatCreated),
      wsClient.on('chat_updated', handleWsChatUpdated),
      wsClient.on('chat_deleted', handleWsChatDeleted),
      wsClient.on('chat_member_added', handleWsChatMemberAdded),
      wsClient.on('chat_member_removed', handleWsChatMemberRemoved),
      wsClient.on('chat_role_changed', handleWsChatRoleChanged),
    ];
  }

  function deactivate() {
    state.isActive = false;
    state.sessionEpoch += 1;
    for (const unsub of state.wsUnsubscribers) {
      unsub();
    }
    state.wsUnsubscribers = [];
    state.currentUser = null;
    state.contacts = [];
    state.chatSeqMap.clear();
    state.locallyRemovedChatIds.clear();
    close();
  }

  return {
    activate,
    deactivate,
    open,
    close,
    syncContacts,
  };
}
