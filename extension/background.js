/**
 * Fatris Page Bridge — MV3 module service worker.
 *
 * Deliberately tiny: this extension is a page-context helper only. The
 * background worker:
 *   - accepts { type: 'FATRIS_PAGE_STATE', state } from our content script and
 *     persists ONLY a freshly sanitized public status object to
 *     chrome.storage.session (key: fatrisPageStatus) and updates the action
 *     badge (no popup / no management UI);
 *   - answers { type: 'GET_STATUS' } with { ok, version, status };
 *   - does nothing else: no network requests, no token/cookie/answer storage,
 *     no keys, no signing, no broadcasting, no proxy/profile management.
 *
 * `chrome` is resolved defensively at module load so importing this file in a
 * plain Node test process without a chrome mock does not throw.
 */
import {
  EXTENSION_VERSION,
  FATRIS_GET_STATUS_MESSAGE,
  FATRIS_PAGE_STATE_MESSAGE,
  STATUS_STORAGE_KEY,
  sanitizeStatusForStorage,
} from './src/protocol.js';

const ext = typeof chrome !== 'undefined' && chrome ? chrome : null;

/** Last sanitized state in this service-worker lifetime (storage fallback). */
let memoryStatus = null;

function isInternalSender(sender) {
  if (sender === undefined || sender === null) return true;
  if (typeof sender !== 'object') return false;
  const ownId = ext && ext.runtime && typeof ext.runtime.id === 'string' ? ext.runtime.id : null;
  if (ownId === null) return true;
  return sender.id === undefined || sender.id === ownId;
}

/**
 * Pure-ish badge projection of a sanitized status. Max four characters so the
 * badge stays legible; contains no sensitive data.
 *
 * @param {ReturnType<typeof sanitizeStatusForStorage>} state
 * @returns {{ text: string, color: string | null }}
 */
export function badgeForState(state) {
  if (state && state.captcha && state.captcha.detected === true) {
    return { text: 'CAP', color: '#b45309' };
  }
  if (state && state.ready && state.ready.entryButton === true) {
    return { text: 'GO', color: '#15803d' };
  }
  if (state && state.ready && (state.ready.walletButton === true || state.ready.connectButton === true)) {
    return { text: 'WAL', color: '#1d4ed8' };
  }
  return { text: '', color: null };
}

async function updateActionBadge(state) {
  const action = ext && ext.action ? ext.action : null;
  if (!action) return;
  const badge = badgeForState(state);
  try {
    if (typeof action.setBadgeText === 'function') await action.setBadgeText({ text: badge.text });
  } catch {
    // Badge is best-effort; never fail state handling because of it.
  }
  if (badge.color !== null) {
    try {
      if (typeof action.setBadgeBackgroundColor === 'function') {
        await action.setBadgeBackgroundColor({ color: badge.color });
      }
    } catch {
      // Ignore badge colour failures.
    }
  }
}

/**
 * Sanitize and store a page status, then refresh the action badge.
 * Unknown fields (including any token/cookie/answer a buggy sender might add)
 * are dropped by sanitizeStatusForStorage before anything touches storage.
 *
 * @param {unknown} state
 * @returns {Promise<{ ok: true }>}
 */
export async function handlePageState(state) {
  const safe = sanitizeStatusForStorage(state);
  memoryStatus = safe;
  try {
    const session = ext && ext.storage ? ext.storage.session : null;
    if (session && typeof session.set === 'function') {
      await session.set({ [STATUS_STORAGE_KEY]: safe });
    }
  } catch {
    // Session storage may be unavailable; memoryStatus still serves GET_STATUS.
  }
  await updateActionBadge(safe);
  return { ok: true };
}

/**
 * Read the latest sanitized status from chrome.storage.session (fallback: the
 * in-memory copy). Re-sanitizes the stored value before returning it.
 *
 * @returns {Promise<ReturnType<typeof sanitizeStatusForStorage> | null>}
 */
export async function getStatus() {
  try {
    const session = ext && ext.storage ? ext.storage.session : null;
    if (session && typeof session.get === 'function') {
      const bag = await session.get(STATUS_STORAGE_KEY);
      const stored = bag ? bag[STATUS_STORAGE_KEY] : undefined;
      if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
        const receivedAt =
          typeof stored.receivedAt === 'number' && Number.isFinite(stored.receivedAt)
            ? stored.receivedAt
            : Date.now();
        return sanitizeStatusForStorage(stored, receivedAt);
      }
    }
  } catch {
    // Fall back to the in-memory copy.
  }
  return memoryStatus;
}

/**
 * Runtime message dispatcher. Exported for tests; the listener below forwards
 * the returned promise to sendResponse.
 *
 * @param {unknown} message
 * @param {{ id?: string } | undefined} [sender]
 * @returns {Promise<unknown>}
 */
export async function handleMessage(message, sender) {
  if (!isInternalSender(sender)) return undefined;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;

  if (message.type === FATRIS_PAGE_STATE_MESSAGE) {
    if (!message.state || typeof message.state !== 'object' || Array.isArray(message.state)) {
      return { ok: false, error: 'INVALID_STATE' };
    }
    await handlePageState(message.state);
    return { ok: true };
  }

  if (message.type === FATRIS_GET_STATUS_MESSAGE) {
    const status = await getStatus();
    return { ok: true, version: EXTENSION_VERSION, status };
  }

  return undefined;
}

// Register listeners only when a chrome runtime is actually present.
if (ext && ext.runtime && ext.runtime.onMessage && typeof ext.runtime.onMessage.addListener === 'function') {
  ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    let pendingResult;
    try {
      pendingResult = handleMessage(message, sender);
    } catch {
      try {
        sendResponse({ ok: false, error: 'INTERNAL_ERROR' });
      } catch {
        // Ignore closed channels.
      }
      return undefined;
    }

    if (!pendingResult || typeof pendingResult.then !== 'function') {
      if (pendingResult !== undefined) {
        try {
          sendResponse(pendingResult);
        } catch {
          // Ignore closed channels.
        }
      }
      return undefined;
    }

    pendingResult.then(
      (response) => {
        try {
          sendResponse(response);
        } catch {
          // Ignore closed channels.
        }
      },
      () => {
        try {
          sendResponse({ ok: false, error: 'INTERNAL_ERROR' });
        } catch {
          // Ignore closed channels.
        }
      },
    );
    return true;
  });
}

if (ext && ext.runtime && ext.runtime.onInstalled && typeof ext.runtime.onInstalled.addListener === 'function') {
  ext.runtime.onInstalled.addListener(() => {
    // Clear any stale badge when the extension is installed/updated/reloaded.
    void updateActionBadge(sanitizeStatusForStorage(null));
  });
}
