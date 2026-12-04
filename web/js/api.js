/**
 * Kokogram API Client (HLD §1.7, §4.1, §4.3)
 *
 * Provides:
 *  - REST client with automatic Bearer token injection and X-Request-ID header.
 *  - Unified error handling: translates { error: { code, message, details } } to ApiError.
 *  - Automatic session cleanup on 401 'unauthorized' with listener notification.
 */

export const TOKEN_STORAGE_KEY = 'kokogram_token';
export const USER_STORAGE_KEY = 'kokogram_user';
export const DEFAULT_API_BASE = '/api/v1';

/**
 * Standard Application Error representation.
 */
export class ApiError extends Error {
  constructor(status, errorPayload) {
    const error = errorPayload?.error || {};
    const isHtml = typeof errorPayload === 'string' && /<(!DOCTYPE|html|head|body)/i.test(errorPayload);
    const fallbackMessage =
      status >= 500
        ? `Сервер недоступен или вернул некорректный ответ (HTTP ${status})`
        : `Ошибка запроса (HTTP ${status})`;
    const message =
      error.message ||
      (typeof errorPayload === 'string' && errorPayload.trim() && !isHtml
        ? errorPayload.trim()
        : fallbackMessage);
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code =
      error.code || (status === 401 ? 'unauthorized' : status >= 500 ? 'service_unavailable' : 'unknown_error');
    this.message = message;
    this.details = Array.isArray(error.details) ? error.details : [];
    this.raw = errorPayload;
  }
}

/* ==========================================================================
   Session & Storage Utilities
   ========================================================================== */

export function getToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

export function getStoredUser() {
  const raw = localStorage.getItem(USER_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function setStoredUser(user) {
  if (user) {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
  } else {
    localStorage.removeItem(USER_STORAGE_KEY);
  }
}

export function clearSession() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  localStorage.removeItem(USER_STORAGE_KEY);
}

let unauthorizedHandler = null;

export function setUnauthorizedHandler(callback) {
  unauthorizedHandler = callback;
}

export function notifyUnauthorized() {
  clearSession();
  if (typeof unauthorizedHandler === 'function') {
    try {
      unauthorizedHandler();
    } catch (e) {
      console.error('[API] Error in unauthorizedHandler:', e);
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('kokogram:unauthorized'));
  }
}

/* ==========================================================================
   HTTP Client Core (fetch + interceptor)
   ========================================================================== */

function isPublicAuthEndpoint(method, urlPath) {
  if (method !== 'POST') return false;
  const pathname = urlPath.replace(/^https?:\/\/[^/]+/, '').split('?')[0].replace(/\/+$/, '');
  return pathname.endsWith('/auth/login') || pathname.endsWith('/auth/register');
}

export async function request(endpoint, options = {}) {
  const { skipAuth = false, baseUrl, token: customToken, ...fetchOptions } = options;
  const method = (fetchOptions.method || 'GET').toUpperCase();
  const base = baseUrl || (typeof window !== 'undefined' && window.__API_BASE__) || DEFAULT_API_BASE;

  let urlPath;
  if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
    urlPath = endpoint;
  } else {
    const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const cleanBase = base.replace(/\/$/, '');
    urlPath =
      normalizedEndpoint === cleanBase || normalizedEndpoint.startsWith(`${cleanBase}/`)
        ? normalizedEndpoint
        : `${cleanBase}${normalizedEndpoint}`;
  }

  const headers = {
    Accept: 'application/json',
    ...(fetchOptions.headers || {}),
  };

  const shouldAttachAuth = !skipAuth && !isPublicAuthEndpoint(method, urlPath);
  const token = customToken || getToken();
  if (shouldAttachAuth && token && !headers['Authorization'] && !headers['authorization']) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    headers['X-Request-ID'] = crypto.randomUUID();
  }

  let body = fetchOptions.body;
  if (body instanceof FormData) {
    // Let the browser set multipart/form-data Content-Type with the boundary
    delete headers['Content-Type'];
    delete headers['content-type'];
  } else if (body && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  // Real fetch execution
  let response;
  try {
    response = await fetch(urlPath, {
      ...fetchOptions,
      method,
      headers,
      body,
    });
  } catch (networkErr) {
    throw new ApiError(503, {
      error: {
        code: 'service_unavailable',
        message: 'Сервер недоступен. Проверьте подключение к сети.',
        details: [{ reason: networkErr.message }],
      },
    });
  }

  if (response.status === 204) {
    return null;
  }

  let data = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  } else {
    data = await response.text();
  }

  if (!response.ok) {
    const apiError = new ApiError(response.status, data);
    if (apiError.status === 401 && apiError.code === 'unauthorized') {
      notifyUnauthorized();
    }
    throw apiError;
  }

  return data;
}

export const api = {
  get: (url, opts = {}) => request(url, { ...opts, method: 'GET' }),
  post: (url, body, opts = {}) => request(url, { ...opts, method: 'POST', body }),
  put: (url, body, opts = {}) => request(url, { ...opts, method: 'PUT', body }),
  patch: (url, body, opts = {}) => request(url, { ...opts, method: 'PATCH', body }),
  delete: (url, opts = {}) => request(url, { ...opts, method: 'DELETE' }),
};

export default api;
