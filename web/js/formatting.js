/**
 * Kokogram Text Formatting & Emoji Module (HLD §4.2, §6; FS F_Chat_13–16)
 *
 * Pure ES-module with zero network requests and no coupling to chat DOM.
 *
 * CRITICAL UNICODE CONTRACT:
 *   The Python `messages` backend measures `text` length, `offset`, and `length`
 *   in Unicode code points (`len(text)`), NOT JavaScript UTF-16 code units (`str.length`).
 *   All offset/length calculations in this module operate strictly in Unicode code points
 *   so that messages containing astral-plane emojis never trigger `422 out_of_bounds`.
 */

export const MAX_MESSAGE_LENGTH = 2000;

export const ENTITY_TYPES = Object.freeze(['bold', 'italic', 'strike']);

const VALID_ENTITY_TYPES = new Set(ENTITY_TYPES);

const ENTITY_TAG_MAP = Object.freeze({
  bold: 'strong',
  italic: 'em',
  strike: 's',
});

const ENTITY_ORDER = Object.freeze({
  bold: 0,
  italic: 1,
  strike: 2,
});

/**
 * Emoji palette from HLD §6.
 */
export const EMOJI_LIST = Object.freeze([
  '😀', '😁', '😍', '😎', '👍', '🔥', '🎉', '❤️',
  '🚀', '✅', '👀', '🤔', '🥳', '🙏', '💯', '📎',
]);

/* ==========================================================================
   Unicode Code Point Helpers (UTF-16 <-> Code Points)
   ========================================================================== */

/**
 * Counts the number of Unicode code points in `text` (matches Python `len(text)`).
 * @param {string} text
 * @returns {number}
 */
export function codePointLength(text) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  let count = 0;
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

/**
 * Converts a JS UTF-16 code-unit index (e.g. `textarea.selectionStart`)
 * into a Unicode code-point offset.
 * @param {string} text
 * @param {number} utf16Offset
 * @returns {number}
 */
export function utf16ToCodePointOffset(text, utf16Offset) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  const rawTarget = Number.isFinite(utf16Offset) ? Math.trunc(utf16Offset) : 0;
  const target = Math.max(0, Math.min(rawTarget, str.length));

  let i = 0;
  let cpOffset = 0;
  while (i < target) {
    const cp = str.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    if (i + step > target) {
      break;
    }
    i += step;
    cpOffset += 1;
  }
  return cpOffset;
}

/**
 * Converts a Unicode code-point offset into a JS UTF-16 code-unit index.
 * @param {string} text
 * @param {number} cpOffset
 * @returns {number}
 */
export function codePointToUtf16Offset(text, cpOffset) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  const target = Math.max(0, Number.isFinite(cpOffset) ? Math.trunc(cpOffset) : 0);

  let i = 0;
  let count = 0;
  while (i < str.length && count < target) {
    const cp = str.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return i;
}

/**
 * Slices `text` using Unicode code-point indices `[startCp, endCp)`.
 * @param {string} text
 * @param {number} [startCp=0]
 * @param {number} [endCp=Infinity]
 * @returns {string}
 */
export function sliceByCodePoints(text, startCp = 0, endCp = Infinity) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  const startIdx = codePointToUtf16Offset(str, startCp);
  if (endCp === Infinity) {
    return str.slice(startIdx);
  }
  const endIdx = codePointToUtf16Offset(str, endCp);
  return str.slice(startIdx, Math.max(startIdx, endIdx));
}

/* ==========================================================================
   Entity Normalization & Style Manipulation
   ========================================================================== */

function resolveTextLength(textOrLength) {
  if (typeof textOrLength === 'number') {
    return Number.isFinite(textOrLength) ? Math.max(0, Math.trunc(textOrLength)) : 0;
  }
  return codePointLength(textOrLength);
}

/**
 * Validates, clamps to `[0, maxLen]`, and merges overlapping or adjacent
 * entities of the same type.
 *
 * @param {Array<{type: string, offset: number, length: number}>} entities
 * @param {string|number} textOrLength Text string or its length in code points
 * @returns {Array<{type: 'bold'|'italic'|'strike', offset: number, length: number}>}
 */
export function normalizeEntities(entities, textOrLength) {
  if (!Array.isArray(entities) || entities.length === 0) {
    return [];
  }

  const maxLen = resolveTextLength(textOrLength);
  if (maxLen <= 0) {
    return [];
  }

  const byType = new Map();
  for (const type of ENTITY_TYPES) {
    byType.set(type, []);
  }

  for (const item of entities) {
    if (!item || typeof item !== 'object') continue;
    if (!VALID_ENTITY_TYPES.has(item.type)) continue;
    if (!Number.isFinite(item.offset) || !Number.isFinite(item.length)) continue;

    const rawStart = Math.trunc(item.offset);
    const rawLen = Math.trunc(item.length);
    if (rawLen <= 0) continue;

    const start = Math.max(0, Math.min(rawStart, maxLen));
    const end = Math.max(start, Math.min(rawStart + rawLen, maxLen));
    if (end <= start) continue;

    byType.get(item.type).push({ start, end });
  }

  const merged = [];
  for (const type of ENTITY_TYPES) {
    const spans = byType.get(type);
    if (spans.length === 0) continue;

    spans.sort((a, b) => a.start - b.start || a.end - b.end);

    let current = { ...spans[0] };
    for (let i = 1; i < spans.length; i += 1) {
      const next = spans[i];
      if (next.start <= current.end) {
        current.end = Math.max(current.end, next.end);
      } else {
        merged.push({
          type,
          offset: current.start,
          length: current.end - current.start,
        });
        current = { ...next };
      }
    }
    merged.push({
      type,
      offset: current.start,
      length: current.end - current.start,
    });
  }

  merged.sort(
    (a, b) =>
      a.offset - b.offset ||
      a.length - b.length ||
      ENTITY_ORDER[a.type] - ENTITY_ORDER[b.type],
  );

  return merged;
}

function clampRange(startOffset, endOffset, maxLen) {
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset)) {
    return [0, 0];
  }
  const s = Math.trunc(startOffset);
  const e = Math.trunc(endOffset);
  const lo = Math.max(0, Math.min(s, e, maxLen));
  const hi = Math.max(0, Math.min(Math.max(s, e), maxLen));
  return [lo, hi];
}

/**
 * Applies `type` style to the code-point range `[startOffset, endOffset)`
 * and merges adjacent/overlapping entities of the same type.
 */
export function applyStyle(text, entities, startOffset, endOffset, type) {
  const maxLen = codePointLength(text);
  const normalized = normalizeEntities(entities, maxLen);
  if (!VALID_ENTITY_TYPES.has(type)) {
    return normalized;
  }

  const [rangeStart, rangeEnd] = clampRange(startOffset, endOffset, maxLen);
  if (rangeEnd <= rangeStart) {
    return normalized;
  }

  return normalizeEntities(
    [...normalized, { type, offset: rangeStart, length: rangeEnd - rangeStart }],
    maxLen,
  );
}

/**
 * Removes `type` style from the code-point range `[startOffset, endOffset)`.
 */
export function removeStyle(text, entities, startOffset, endOffset, type) {
  const maxLen = codePointLength(text);
  const normalized = normalizeEntities(entities, maxLen);
  if (!VALID_ENTITY_TYPES.has(type)) {
    return normalized;
  }

  const [rangeStart, rangeEnd] = clampRange(startOffset, endOffset, maxLen);
  if (rangeEnd <= rangeStart) {
    return normalized;
  }

  const next = [];
  for (const entity of normalized) {
    if (entity.type !== type) {
      next.push(entity);
      continue;
    }

    const eStart = entity.offset;
    const eEnd = entity.offset + entity.length;

    if (eEnd <= rangeStart || eStart >= rangeEnd) {
      next.push(entity);
      continue;
    }

    if (eStart < rangeStart) {
      next.push({ type, offset: eStart, length: rangeStart - eStart });
    }
    if (eEnd > rangeEnd) {
      next.push({ type, offset: rangeEnd, length: eEnd - rangeEnd });
    }
  }

  return normalizeEntities(next, maxLen);
}

/**
 * Toggles `type` style on the code-point range `[startOffset, endOffset)`:
 * removes the style if the entire range is already styled with `type`,
 * otherwise applies it and merges overlapping/adjacent spans.
 */
export function toggleStyle(text, entities, startOffset, endOffset, type) {
  const maxLen = codePointLength(text);
  const normalized = normalizeEntities(entities, maxLen);
  if (!VALID_ENTITY_TYPES.has(type)) {
    return normalized;
  }

  const [rangeStart, rangeEnd] = clampRange(startOffset, endOffset, maxLen);
  if (rangeEnd <= rangeStart) {
    return normalized;
  }

  const isFullyCovered = normalized.some(
    (entity) =>
      entity.type === type &&
      entity.offset <= rangeStart &&
      entity.offset + entity.length >= rangeEnd,
  );

  return isFullyCovered
    ? removeStyle(text, normalized, rangeStart, rangeEnd, type)
    : applyStyle(text, normalized, rangeStart, rangeEnd, type);
}

/* ==========================================================================
   Text Editing & Emoji Insertion
   ========================================================================== */

/**
 * Recalculates `entities` when a code-point range `[editStart, editStart + deletedLength)`
 * is replaced by `insertedLength` code points.
 *
 * @param {Array<{type: string, offset: number, length: number}>} entities
 * @param {number} editStart Code-point start index of the edit
 * @param {number} deletedLength Number of deleted code points
 * @param {number} insertedLength Number of inserted code points
 * @param {number} newTextLength Total length of resulting text in code points
 * @returns {Array<{type: 'bold'|'italic'|'strike', offset: number, length: number}>}
 */
export function adjustEntitiesForEdit(
  entities,
  editStart,
  deletedLength,
  insertedLength,
  newTextLength,
) {
  if (!Array.isArray(entities) || entities.length === 0) {
    return [];
  }

  const start = Math.max(0, Math.trunc(editStart));
  const delLen = Math.max(0, Math.trunc(deletedLength));
  const insLen = Math.max(0, Math.trunc(insertedLength));
  const editEnd = start + delLen;
  const delta = insLen - delLen;

  const adjusted = [];
  for (const entity of entities) {
    if (!entity || !VALID_ENTITY_TYPES.has(entity.type)) continue;
    if (!Number.isFinite(entity.offset) || !Number.isFinite(entity.length)) continue;

    const eStart = Math.trunc(entity.offset);
    const eLen = Math.trunc(entity.length);
    if (eLen <= 0) continue;
    const eEnd = eStart + eLen;

    if (delLen === 0) {
      // Pure insertion at `start`
      if (eEnd <= start) {
        adjusted.push({ type: entity.type, offset: eStart, length: eLen });
      } else if (start <= eStart) {
        adjusted.push({ type: entity.type, offset: eStart + insLen, length: eLen });
      } else {
        // Strictly inside entity: expand to keep span continuous
        adjusted.push({ type: entity.type, offset: eStart, length: eLen + insLen });
      }
      continue;
    }

    // Replacement / deletion over [start, editEnd)
    if (eEnd <= start) {
      adjusted.push({ type: entity.type, offset: eStart, length: eLen });
    } else if (eStart >= editEnd) {
      adjusted.push({ type: entity.type, offset: eStart + delta, length: eLen });
    } else if (eStart < start && eEnd > editEnd) {
      // Edit strictly inside entity
      const newLen = eLen + delta;
      if (newLen > 0) {
        adjusted.push({ type: entity.type, offset: eStart, length: newLen });
      }
    } else if (eStart < start) {
      // Tail of entity overlapped the edit range
      const newLen = start - eStart;
      if (newLen > 0) {
        adjusted.push({ type: entity.type, offset: eStart, length: newLen });
      }
    } else if (eEnd > editEnd) {
      // Head of entity overlapped the edit range
      const newStart = start + insLen;
      const newEnd = eEnd + delta;
      if (newEnd > newStart) {
        adjusted.push({ type: entity.type, offset: newStart, length: newEnd - newStart });
      }
    }
    // Else: entity was completely inside [start, editEnd) -> removed
  }

  return normalizeEntities(adjusted, newTextLength);
}

/**
 * Replaces the code-point range `[startOffset, endOffset)` with `replacementText`
 * and recalculates `entities`.
 *
 * @param {string} text
 * @param {Array<{type: string, offset: number, length: number}>} entities
 * @param {number} startOffset
 * @param {number} endOffset
 * @param {string} replacementText
 * @returns {{ text: string, entities: Array, cursorOffset: number }}
 */
export function applyTextEdit(text, entities, startOffset, endOffset, replacementText) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  const replacement = typeof replacementText === 'string' ? replacementText : String(replacementText ?? '');
  const oldLen = codePointLength(str);
  const [rangeStart, rangeEnd] = clampRange(startOffset, endOffset, oldLen);

  const utf16Start = codePointToUtf16Offset(str, rangeStart);
  const utf16End = codePointToUtf16Offset(str, rangeEnd);
  const newText = str.slice(0, utf16Start) + replacement + str.slice(utf16End);

  const deletedLen = rangeEnd - rangeStart;
  const insertedLen = codePointLength(replacement);
  const newLen = oldLen - deletedLen + insertedLen;

  const normalizedOld = normalizeEntities(entities, oldLen);
  const newEntities = adjustEntitiesForEdit(
    normalizedOld,
    rangeStart,
    deletedLen,
    insertedLen,
    newLen,
  );

  return {
    text: newText,
    entities: newEntities,
    cursorOffset: rangeStart + insertedLen,
  };
}

/**
 * Recalculates `entities` after arbitrary text change from `oldText` to `newText`
 * (e.g. from a textarea `input` event), computing the minimal contiguous code-point diff.
 *
 * @param {string} oldText
 * @param {string} newText
 * @param {Array<{type: string, offset: number, length: number}>} entities
 * @param {number} [newCursorOffset] Optional post-edit code-point cursor offset to disambiguate repeated chars
 * @returns {Array<{type: 'bold'|'italic'|'strike', offset: number, length: number}>}
 */
export function recalculateEntitiesOnTextChange(oldText, newText, entities, newCursorOffset) {
  const prevChars = Array.from(typeof oldText === 'string' ? oldText : String(oldText ?? ''));
  const nextChars = Array.from(typeof newText === 'string' ? newText : String(newText ?? ''));
  const normalizedOld = normalizeEntities(entities, prevChars.length);

  if (normalizedOld.length === 0) {
    return [];
  }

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

  return adjustEntitiesForEdit(
    normalizedOld,
    prefix,
    prevEnd - prefix,
    nextEnd - prefix,
    nextChars.length,
  );
}

/**
 * Inserts an emoji at `cursorOffset` (in Unicode code points) and updates `entities`.
 *
 * @param {string} text
 * @param {Array<{type: string, offset: number, length: number}>} entities
 * @param {number} cursorOffset
 * @param {string} emoji
 * @returns {{ text: string, entities: Array, cursorOffset: number }}
 */
export function insertEmoji(text, entities, cursorOffset, emoji) {
  const emojiStr = typeof emoji === 'string' ? emoji : String(emoji ?? '');
  return applyTextEdit(text, entities, cursorOffset, cursorOffset, emojiStr);
}

/* ==========================================================================
   Safe DOM Rendering (Strictly without innerHTML)
   ========================================================================== */

/**
 * Safely renders `text` with `entities` into a `DocumentFragment` using only
 * `document.createElement` (`<strong>`, `<em>`, `<s>`) and `document.createTextNode`.
 * Supports nested and partially overlapping entities without XSS risk.
 *
 * @param {string} text
 * @param {Array<{type: string, offset: number, length: number}>} [entities=[]]
 * @param {Document} [doc]
 * @returns {DocumentFragment}
 */
export function renderFormattedText(text, entities = [], doc = globalThis.document) {
  const fragment = doc.createDocumentFragment();
  const str = typeof text === 'string' ? text : String(text ?? '');
  if (!str) {
    return fragment;
  }

  const codePoints = Array.from(str);
  const len = codePoints.length;
  const normalized = normalizeEntities(entities, len);

  if (normalized.length === 0) {
    fragment.appendChild(doc.createTextNode(str));
    return fragment;
  }

  const boundarySet = new Set([0, len]);
  for (const entity of normalized) {
    boundarySet.add(entity.offset);
    boundarySet.add(entity.offset + entity.length);
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  // Stack of currently open wrapper elements: [{ type, element }]
  const activeStack = [];

  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const segStart = boundaries[i];
    const segEnd = boundaries[i + 1];
    if (segEnd <= segStart) continue;

    const segText = codePoints.slice(segStart, segEnd).join('');

    // Entities covering this elementary segment, sorted outer -> inner
    const covering = normalized
      .filter((e) => e.offset <= segStart && e.offset + e.length >= segEnd)
      .sort(
        (a, b) =>
          a.offset - b.offset ||
          b.length - a.length ||
          ENTITY_ORDER[a.type] - ENTITY_ORDER[b.type],
      );

    let commonPrefixLen = 0;
    while (
      commonPrefixLen < activeStack.length &&
      commonPrefixLen < covering.length &&
      activeStack[commonPrefixLen].type === covering[commonPrefixLen].type
    ) {
      commonPrefixLen += 1;
    }

    activeStack.length = commonPrefixLen;

    let container =
      activeStack.length > 0 ? activeStack[activeStack.length - 1].element : fragment;

    for (let j = commonPrefixLen; j < covering.length; j += 1) {
      const type = covering[j].type;
      const el = doc.createElement(ENTITY_TAG_MAP[type]);
      container.appendChild(el);
      activeStack.push({ type, element: el });
      container = el;
    }

    container.appendChild(doc.createTextNode(segText));
  }

  return fragment;
}
