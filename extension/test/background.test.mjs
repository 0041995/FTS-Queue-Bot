import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Import background.js with a minimal chrome mock. The mock only implements
 * runtime messaging, storage.session and action badge calls — if the service
 * worker reached for anything else (tabs, cookies, webRequest, network, ...)
 * it would throw here.
 */
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const sessionBag = Object.create(null);
const storageSetCalls = [];
const badgeTexts = [];
const badgeColors = [];
const messageListeners = [];
const installedListeners = [];

globalThis.chrome = {
  runtime: {
    id: EXTENSION_ID,
    onMessage: {
      addListener(listener) {
        messageListeners.push(listener);
      },
    },
    onInstalled: {
      addListener(listener) {
        installedListeners.push(listener);
      },
    },
  },
  storage: {
    session: {
      async set(items) {
        storageSetCalls.push(items);
        for (const [key, value] of Object.entries(items)) sessionBag[key] = value;
      },
      async get(key) {
        return Object.prototype.hasOwnProperty.call(sessionBag, key) ? { [key]: sessionBag[key] } : {};
      },
    },
  },
  action: {
    async setBadgeText({ text }) {
      badgeTexts.push(text);
    },
    async setBadgeBackgroundColor({ color }) {
      badgeColors.push(color);
    },
  },
};

const background = await import('../background.js');

function dispatch(message, sender = { id: EXTENSION_ID }) {
  return new Promise((resolve, reject) => {
    assert.equal(messageListeners.length, 1, 'one runtime.onMessage listener expected');
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let returned;
    try {
      returned = messageListeners[0](message, sender, finish);
    } catch (error) {
      reject(error);
      return;
    }
    if (returned !== true && !settled) resolve(undefined);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('background listener neither responded nor released the channel'));
      }
    }, 2000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

function fullState(overrides = {}) {
  return {
    schemaVersion: 1,
    bestEffort: true,
    available: true,
    extensionId: EXTENSION_ID,
    updatedAt: 1700000000123,
    path: '/dapp/game',
    ready: { walletButton: false, connectButton: false, entryButton: true, captchaPrompt: false },
    counts: {
      buttons: 6,
      links: 2,
      inputs: 1,
      roleButtons: 1,
      textareas: 0,
      canvases: 1,
      images: 3,
      dialogs: 0,
      forms: 0,
    },
    captcha: { detected: false, textHint: false, inputPresent: false, promptPresent: false },
    ...overrides,
  };
}

test('background service worker', async (t) => {
  await t.test('registers listeners only through chrome.runtime and clears the badge on install', async () => {
    assert.equal(messageListeners.length, 1);
    assert.equal(installedListeners.length, 1);
    assert.deepEqual(Object.keys(background).sort(), ['badgeForState', 'getStatus', 'handleMessage', 'handlePageState']);

    installedListeners[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(badgeTexts.at(-1), '');
  });

  await t.test('FATRIS_PAGE_STATE sanitizes, stores in storage.session and updates the badge', async () => {
    storageSetCalls.length = 0;
    badgeTexts.length = 0;
    badgeColors.length = 0;

    const wild = fullState({
      updatedAt: 1700000000123.7,
      path: '/dapp/game?token=SECRET_QUERY#SECRET_FRAGMENT',
      token: 'SECRET_TOKEN',
      cookie: 'sid=SECRET_COOKIE',
      answer: 'SECRET_ANSWER',
      captchaAnswer: 'SECRET_CAPTCHA_ANSWER',
      authorization: 'Bearer SECRET_AUTH',
      rawText: 'SECRET_PAGE_TEXT',
      headers: { authorization: 'Bearer SECRET_HEADER' },
      ready: { walletButton: true, connectButton: false, entryButton: true, captchaPrompt: false, extra: true },
      captcha: { detected: true, textHint: true, inputPresent: false, promptPresent: false, raw: 'SECRET_CAPTCHA' },
      counts: { buttons: 6, links: 2, inputs: 1, roleButtons: 1, textareas: 0, canvases: 1, images: 3, dialogs: 0, forms: 0, extra: 10 },
    });

    const response = await dispatch({ type: 'FATRIS_PAGE_STATE', state: wild });
    assert.deepEqual(response, { ok: true });

    assert.equal(storageSetCalls.length, 1);
    const stored = sessionBag.fatrisPageStatus;
    assert.ok(stored, 'fatrisPageStatus should be stored in chrome.storage.session');
    assert.deepEqual(Object.keys(storageSetCalls[0]), ['fatrisPageStatus']);

    assert.equal(stored.schemaVersion, 1);
    assert.equal(stored.bestEffort, true);
    assert.equal(stored.available, true);
    assert.equal(stored.extensionId, EXTENSION_ID);
    assert.equal(stored.updatedAt, 1700000000123);
    assert.equal(typeof stored.receivedAt, 'number');
    assert.equal(stored.path, '/dapp/game');
    assert.deepEqual(stored.ready, { walletButton: true, connectButton: false, entryButton: true, captchaPrompt: false });
    assert.deepEqual(stored.captcha, { detected: true, textHint: true, inputPresent: false, promptPresent: false });
    assert.equal(stored.counts.buttons, 6);
    assert.equal('extra' in stored.counts, false);

    assert.deepEqual(Object.keys(stored).sort(), [
      'available',
      'bestEffort',
      'captcha',
      'counts',
      'extensionId',
      'path',
      'ready',
      'receivedAt',
      'schemaVersion',
      'updatedAt',
    ]);
    const serialized = JSON.stringify(stored);
    for (const marker of ['SECRET', 'token', 'cookie', 'answer', 'authorization', 'headers', 'rawText', 'extra']) {
      assert.equal(serialized.includes(marker), false, `stored status leaked: ${marker}`);
    }

    // Captcha detected wins the badge priority: CAP / amber.
    assert.equal(badgeTexts.at(-1), 'CAP');
    assert.equal(badgeColors.at(-1), '#b45309');
  });

  await t.test('GET_STATUS returns the sanitized status from storage', async () => {
    const response = await dispatch({ type: 'GET_STATUS' });
    assert.equal(response.ok, true);
    assert.equal(response.version, '1.14.0');
    assert.deepEqual(response.status, sessionBag.fatrisPageStatus);
    assert.equal(response.status.ready.entryButton, true);
    assert.equal(response.status.token, undefined);
    assert.equal(response.status.answer, undefined);
  });

  await t.test('badge priority: entry -> GO, wallet/connect -> WAL, none -> empty', async () => {
    badgeTexts.length = 0;
    badgeColors.length = 0;

    await dispatch({
      type: 'FATRIS_PAGE_STATE',
      state: fullState({ captcha: { detected: false, textHint: false, inputPresent: false, promptPresent: false } }),
    });
    assert.equal(badgeTexts.at(-1), 'GO');
    assert.equal(badgeColors.at(-1), '#15803d');

    await dispatch({
      type: 'FATRIS_PAGE_STATE',
      state: fullState({
        ready: { walletButton: false, connectButton: true, entryButton: false, captchaPrompt: false },
      }),
    });
    assert.equal(badgeTexts.at(-1), 'WAL');
    assert.equal(badgeColors.at(-1), '#1d4ed8');

    await dispatch({
      type: 'FATRIS_PAGE_STATE',
      state: fullState({ ready: { walletButton: false, connectButton: false, entryButton: false, captchaPrompt: false } }),
    });
    assert.equal(badgeTexts.at(-1), '');
    assert.equal(sessionBag.fatrisPageStatus.ready.entryButton, false);
  });

  await t.test('invalid state messages are rejected without touching storage or badge', async () => {
    const before = JSON.stringify(sessionBag.fatrisPageStatus);
    const badgeCount = badgeTexts.length;
    const setCount = storageSetCalls.length;

    for (const state of [null, undefined, [], 'text', 42, true]) {
      const response = await dispatch({ type: 'FATRIS_PAGE_STATE', state });
      assert.deepEqual(response, { ok: false, error: 'INVALID_STATE' });
    }
    assert.equal(JSON.stringify(sessionBag.fatrisPageStatus), before);
    assert.equal(badgeTexts.length, badgeCount);
    assert.equal(storageSetCalls.length, setCount);
  });

  await t.test('messages from other senders and unknown message types are ignored', async () => {
    const before = JSON.stringify(sessionBag.fatrisPageStatus);
    const setCount = storageSetCalls.length;

    const foreign = await dispatch(
      { type: 'FATRIS_PAGE_STATE', state: fullState({ ready: { walletButton: true, connectButton: true, entryButton: true, captchaPrompt: true } }) },
      { id: 'some-other-extension-id' },
    );
    assert.equal(foreign, undefined);

    assert.equal(await dispatch({ type: 'GET_STATUS' }, { id: 'some-other-extension-id' }), undefined);
    assert.equal(await dispatch({ type: 'UNKNOWN_TYPE' }), undefined);
    assert.equal(await dispatch(null), undefined);
    assert.equal(await dispatch('FATRIS_PAGE_STATE'), undefined);

    assert.equal(JSON.stringify(sessionBag.fatrisPageStatus), before);
    assert.equal(storageSetCalls.length, setCount);
  });

  await t.test('exported helpers work directly and badgeForState is pure', async () => {
    const state = fullState({ captcha: { detected: true, textHint: true, inputPresent: false, promptPresent: false } });
    const result = await background.handlePageState(state);
    assert.deepEqual(result, { ok: true });
    const status = await background.getStatus();
    assert.equal(status.ready.entryButton, true);
    assert.equal(status.captcha.detected, true);
    assert.equal(status.token, undefined);

    assert.deepEqual(background.badgeForState({ captcha: { detected: true } }), { text: 'CAP', color: '#b45309' });
    assert.deepEqual(background.badgeForState({ ready: { entryButton: true } }), { text: 'GO', color: '#15803d' });
    assert.deepEqual(background.badgeForState({ ready: { walletButton: true } }), { text: 'WAL', color: '#1d4ed8' });
    assert.deepEqual(background.badgeForState({ ready: { connectButton: true } }), { text: 'WAL', color: '#1d4ed8' });
    assert.deepEqual(background.badgeForState({ ready: {}, captcha: {} }), { text: '', color: null });
    assert.deepEqual(background.badgeForState(null), { text: '', color: null });

    const messageResult = await background.handleMessage({ type: 'GET_STATUS' });
    assert.equal(messageResult.ok, true);
    assert.equal(messageResult.version, '1.14.0');
    assert.equal(messageResult.status.ready.entryButton, true);
  });
});
