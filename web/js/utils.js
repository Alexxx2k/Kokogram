/**
 * Kokogram UI & Formatting Helpers
 */

import { ApiError } from './api.js';

/**
 * Computes 1-2 character initials from a username or group title.
 * Supports Latin, Cyrillic, and numeric characters.
 * @param {string} name
 * @returns {string}
 */
export function getInitials(name) {
  const cleaned = String(name || '').trim();
  if (!cleaned) return 'U';

  const parts = cleaned
    .split(/[\s_-]+/)
    .map((part) => part.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);

  if (parts.length >= 2) {
    const first = [...parts[0]][0] || '';
    const second = [...parts[1]][0] || '';
    return `${first}${second}`.toUpperCase() || 'U';
  }

  if (parts.length === 1) {
    return [...parts[0]].slice(0, 2).join('').toUpperCase() || 'U';
  }

  return 'U';
}

/**
 * Renders either an avatar <img> (with automatic fallback to initials on load error)
 * or text initials inside the given container element.
 * @param {HTMLElement|null} containerEl
 * @param {object} options
 * @param {string|null|undefined} [options.avatarUrl]
 * @param {string} [options.name]
 * @param {boolean} [options.isGroup]
 */
export function renderAvatar(containerEl, { avatarUrl, name, isGroup = false } = {}) {
  if (!containerEl) return;

  const initials = getInitials(name);
  containerEl.classList.toggle('is-group', Boolean(isGroup));
  containerEl.textContent = '';

  if (avatarUrl) {
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.src = avatarUrl;
    img.alt = name ? String(name) : 'Аватар';
    img.loading = 'lazy';
    img.addEventListener(
      'error',
      () => {
        if (img.parentNode === containerEl) {
          containerEl.textContent = initials;
        }
      },
      { once: true },
    );
    containerEl.appendChild(img);
  } else {
    containerEl.textContent = initials;
  }
}

/**
 * Formats an ISO 8601 timestamp for compact display in the chat list.
 * @param {string|null|undefined} isoString
 * @returns {string}
 */
export function formatShortTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const isSameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isSameDay) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return 'Вчера';
  }

  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

/**
 * Formats an API or unexpected error into a user-friendly message.
 * @param {unknown} err
 * @param {string} [fallback]
 * @returns {string}
 */
export function formatApiError(err, fallback = 'Ошибка соединения с сервером') {
  if (err instanceof ApiError) {
    return `Ошибка (${err.code}): ${err.message}`;
  }
  return fallback;
}
