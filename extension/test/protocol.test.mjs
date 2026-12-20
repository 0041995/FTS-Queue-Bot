import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ALLOWED_API_METHOD,
  ALLOWED_API_PATHS,
  EXTENSION_VERSION,
  EXT_REQUEST_SOURCE,
  EXT_RESPONSE_SOURCE,
  EXT_STATE_SOURCE,
  FATRIS_GET_STATUS_MESSAGE,
  FATRIS_PAGE_STATE_MESSAGE,
  MAX_REQUEST_BODY_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_TOKEN_LENGTH,
  STATUS_COUNT_KEYS,
  STATUS_STORAGE_KEY,
  buildFetchHeaders,
  buildFetchInit,
  isAllowedApiPath,
  normalizeToken,
  sanitizeStatusForStorage,
  serializeRequestBody,
  utf8ByteLength,
} from '../src/protocol.js';

const FORBIDDEN_HEADER_NAMES = [
  'origin',
  'referer',
  'referrer',
  'user-agent',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'cookie',
];

test('protocol constants are stable and complete', () => {
  assert.equal(EXTENSION_VERSION, '1.11.0');
  assert.equal(EXT_REQUEST_SOURCE, 'fatris-ext:request');
  assert.equal(EXT_RESPONSE_SOURCE, 'fatris-ext:response');
  assert.equal(EXT_STATE_SOURCE, 'fatris-ext:state');
  assert.equal(FATRIS_PAGE_STATE_MESSAGE, 'FATRIS_PAGE_STATE');
  assert.equal(FATRIS_GET_STATUS_MESSAGE, 'GET_STATUS');
  assert.equal(STATUS_STORAGE_KEY, 'fatrisPageStatus');
  assert.equal(ALLOWED_API_METHOD, 'POST');
  assert.equal(MAX_RESPONSE_BYTES, 24 * 1024);
  assert.equal(MAX_REQUEST_BODY_BYTES, 256 * 1024);
  assert.equal(MAX_TOKEN_LENGTH, 8192);
  assert.deepEqual([...ALLOWED_API_PATHS], [
    '/api/entry-permit/challenge',
    '/api/entry-permit/session',
    '/api/entry-permit/permit',
    '/api/entry-permit/captcha/refresh',
    '/api/fstar-permit/challenge',
    '/api/fstar-permit/session',
    '/api/fstar-permit/permit',
    '/api/fstar-permit/captcha/refresh',
  ]);
  assert.equal(ALLOWED_API_PATHS.length, 8);
  assert.equal(new Set(ALLOWED_API_PATHS).size, 8, 'allowlist must not contain duplicates');
  assert.ok(Object.isFrozen(ALLOWED_API_PATHS));
  const v9Paths = ALLOWED_API_PATHS.filter((path) => path.startsWith('/api/entry-permit/'));
  const fstarPaths = ALLOWED_API_PATHS.filter((path) => path.startsWith('/api/fstar-permit/'));
  assert.equal(v9Paths.length, 4, 'four V9 entry-permit paths');
  assert.equal(fstarPaths.length, 4, 'four FStar permit paths');
  assert.equal(v9Paths.length + fstarPaths.length, ALLOWED_API_PATHS.length, 'no path outside the two permit API prefixes');
  for (const path of ALLOWED_API_PATHS) {
    assert.match(path, /^\/api\/(?:entry|fstar)-permit\/(?:challenge|session|permit|captcha\/refresh)$/);
  }
  assert.deepEqual([...STATUS_COUNT_KEYS], [
    'buttons',
    'links',
    'inputs',
    'roleButtons',
    'textareas',
    'canvases',
    'images',
    'dialogs',
    'forms',
  ]);
});

test('isAllowedApiPath accepts exactly the eight allowed relative paths', () => {
  assert.equal(ALLOWED_API_PATHS.length, 8);
  for (const path of ALLOWED_API_PATHS) {
    assert.equal(isAllowedApiPath(path), true, path);
  }
});

test('isAllowedApiPath rejects absolute URLs, variants, injections and non-strings', () => {
  const rejected = [
    'https://fatris.fans/api/entry-permit/session',
    'http://fatris.fans/api/entry-permit/session',
    'https://fatris.fans/api/entry-permit/challenge',
    'http://127.0.0.1:3000/api/entry-permit/session',
    'http://localhost/api/entry-permit/session',
    '//fatris.fans/api/entry-permit/session',
    '///api/entry-permit/session',
    '/api/entry-permit/session/',
    '/api/entry-permit/session?x=1',
    '/api/entry-permit/session?',
    '/api/entry-permit/session#frag',
    '/api/entry-permit/session/../permit',
    '/api/entry-permit/../entry-permit/session',
    '/api/entry-permit/session%2f',
    '/api/entry-permit/%73ession',
    '/api/entry-permit/SESSION',
    '/api/entry-permit/session ',
    ' /api/entry-permit/session',
    '/api/entry-permit/session\n',
    '/api/entry-permit/session\r\nX-Test: 1',
    '/api/entry-permit/',
    '/api/entry-permit/captcha',
    '/api/entry-permit/captcha/refresh/',
    '/api/entry-permit/captcha/refresh?token=abc',
    '/api/entry-permit/refresh',
    '/api/entry-permit/challenge/session',
    '/api/entry-permit/session/permit',
    // FStar permit API family: only the four exact paths are allowed.
    'https://fatris.fans/api/fstar-permit/session',
    'http://fatris.fans/api/fstar-permit/session',
    'https://fatris.fans/fstar/api/fstar-permit/session',
    'http://127.0.0.1:3000/api/fstar-permit/session',
    'http://localhost/api/fstar-permit/session',
    '//fatris.fans/api/fstar-permit/session',
    '///api/fstar-permit/session',
    '/api/fstar-permit',
    '/api/fstar-permit/',
    '/api/fstar-permit/session/',
    '/api/fstar-permit/session?x=1',
    '/api/fstar-permit/session?',
    '/api/fstar-permit/session#frag',
    '/api/fstar-permit/session/../permit',
    '/api/fstar-permit/../fstar-permit/session',
    '/api/fstar-permit/session%2f',
    '/api/fstar-permit/%73ession',
    '/api/fstar-permit/SESSION',
    '/api/fstar-permit/session ',
    ' /api/fstar-permit/session',
    '/api/fstar-permit/session\n',
    '/api/fstar-permit/session\r\nX-Test: 1',
    '/api/fstar-permit/captcha',
    '/api/fstar-permit/captcha/refresh/',
    '/api/fstar-permit/captcha/refresh?token=abc',
    '/api/fstar-permit/refresh',
    '/api/fstar-permit/challenge/session',
    '/api/fstar-permit/session/permit',
    '/api/fstar-permit/session/extra',
    '/api/fstar-permit//session',
    '/api//fstar-permit/session',
    'api/fstar-permit/session',
    '\\api\\fstar-permit\\session',
    '/api\\fstar-permit\\session',
    '/api/fstar/permit/session',
    '/api/fstar-permits/session',
    '/api/fstar-permit2/session',
    '/api/entry-permit/fstar-permit/session',
    '/api/fstar-permit/entry-permit/session',
    '/api/fstar-permit/status',
    '/api/fstar-permit/claim',
    '/api/fstar-permit/enter',
    '/api/fstar-permit/captcha/refresh/extra',
    '/api/session',
    'api/entry-permit/session',
    '\\api\\entry-permit\\session',
    '/api\\entry-permit\\session',
    '',
    ' ',
    null,
    undefined,
    0,
    42,
    true,
    {},
    [],
    ['/api/entry-permit/session'],
    { toString: () => '/api/entry-permit/session' },
    new String('/api/entry-permit/session'), // eslint-disable-line no-new-wrappers
  ];
  for (const path of rejected) {
    assert.equal(isAllowedApiPath(path), false, `expected rejection: ${String(path)}`);
  }
});

test('allowlist is an exact eight-endpoint list, never a prefix rule for either permit API', () => {
  const expected = [];
  for (const family of ['entry', 'fstar']) {
    for (const endpoint of ['challenge', 'session', 'permit', 'captcha/refresh']) {
      expected.push(`/api/${family}-permit/${endpoint}`);
    }
  }
  assert.deepEqual([...ALLOWED_API_PATHS].sort(), expected.sort());

  for (const prefix of ['/api/entry-permit', '/api/fstar-permit']) {
    for (const suffix of [
      '', '/', '//',
      '/challenge/', '/session/', '/permit/', '/captcha', '/captcha/', '/captcha/refresh/',
      '/status', '/info', '/validate', '/claim', '/enter', '/refresh', '/auth',
      '/challenge/x', '/session/x', '/permit/x', '/captcha/refresh/x',
      '/challenge/session', '/session/permit',
      '/Challenge', '/Session', '/Permit', '/Captcha/Refresh',
    ]) {
      const candidate = `${prefix}${suffix}`;
      assert.equal(isAllowedApiPath(candidate), false, `must reject ${JSON.stringify(candidate)}`);
    }
  }

  for (const candidate of [
    '/api/entry-permit/fstar-permit/session',
    '/api/fstar-permit/entry-permit/session',
    '/api/fstar/permit/session',
    '/api/fstar-permits/session',
    '/api/entry-permits/session',
    '/api/permit/session',
    '/api/entry-permit-session',
    '/api/fstar-permit-session',
  ]) {
    assert.equal(isAllowedApiPath(candidate), false, `must reject ${JSON.stringify(candidate)}`);
  }
});

test('classic content scripts mirror the exact eight-path protocol allowlist', () => {
  for (const rel of ['page-bridge.js', 'content.js']) {
    const source = fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    const match = /const ALLOWED_PATHS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(source);
    assert.ok(match, `${rel} must declare ALLOWED_PATHS`);
    const paths = [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
    assert.deepEqual(paths, [...ALLOWED_API_PATHS], `${rel} ALLOWED_PATHS must mirror src/protocol.js`);
  }
});

test('normalizeToken returns empty for absent/blank and trims a valid token', () => {
  assert.equal(normalizeToken(undefined), '');
  assert.equal(normalizeToken(null), '');
  assert.equal(normalizeToken(''), '');
  assert.equal(normalizeToken('   '), '');
  assert.equal(normalizeToken('  abc.def-123  '), 'abc.def-123');
});

test('normalizeToken rejects non-strings, control characters and oversized tokens without leaking them', () => {
  for (const token of [123, {}, [], true, Symbol('token')]) {
    assert.throws(() => normalizeToken(token), TypeError);
  }
  const secret = 'SECRET-TOKEN-VALUE';
  for (const bad of [`${secret}\r\nX-Evil: 1`, `${secret}\n`, `${secret}\r`, `${secret}\u0000`, `a\tb`, `a\u007fb`]) {
    assert.throws(
      () => normalizeToken(bad),
      (error) => error instanceof TypeError && !String(error.message).includes(secret),
    );
  }
  assert.throws(() => normalizeToken('x'.repeat(MAX_TOKEN_LENGTH + 1)), TypeError);
  assert.equal(normalizeToken('x'.repeat(MAX_TOKEN_LENGTH)).length, MAX_TOKEN_LENGTH);
});

test('buildFetchHeaders only adds content-type and optional authorization', () => {
  assert.deepEqual(buildFetchHeaders(), { 'content-type': 'application/json' });
  assert.deepEqual(buildFetchHeaders(undefined), { 'content-type': 'application/json' });
  assert.deepEqual(buildFetchHeaders(null), { 'content-type': 'application/json' });
  assert.deepEqual(buildFetchHeaders(''), { 'content-type': 'application/json' });
  assert.deepEqual(buildFetchHeaders('   '), { 'content-type': 'application/json' });
  assert.equal(Object.prototype.hasOwnProperty.call(buildFetchHeaders(''), 'authorization'), false);

  const headers = buildFetchHeaders('  tok.en-123  ');
  assert.deepEqual(headers, {
    'content-type': 'application/json',
    authorization: 'Bearer tok.en-123',
  });
  assert.deepEqual(Object.keys(headers).sort(), ['authorization', 'content-type']);
  for (const name of Object.keys(headers)) {
    assert.equal(FORBIDDEN_HEADER_NAMES.includes(name.toLowerCase()), false);
  }
});

test('buildFetchInit produces a strict POST/same-origin/JSON init', () => {
  const init = buildFetchInit({ body: { wallet: '0xabc', signature: '0xsig' }, token: 'tok' });
  assert.deepEqual(Object.keys(init).sort(), ['body', 'credentials', 'headers', 'method']);
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.deepEqual(init.headers, {
    'content-type': 'application/json',
    authorization: 'Bearer tok',
  });
  assert.equal(typeof init.body, 'string');
  assert.deepEqual(JSON.parse(init.body), { wallet: '0xabc', signature: '0xsig' });
});

test('buildFetchInit omits authorization without a token and omits body when undefined', () => {
  const init = buildFetchInit({});
  assert.deepEqual(init, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal('body' in init, false);
  assert.equal('authorization' in init.headers, false);

  const blank = buildFetchInit({ token: '   ', body: { a: 1 } });
  assert.equal('authorization' in blank.headers, false);
  assert.deepEqual(JSON.parse(blank.body), { a: 1 });

  const nullBody = buildFetchInit({ body: null });
  assert.equal(nullBody.body, 'null');
});

test('buildFetchInit treats string bodies as pre-serialized JSON and passes them through verbatim', () => {
  const raw = '{"room":3,"captchaAnswer":"abc"}';
  const init = buildFetchInit({ body: raw, token: 't' });
  assert.equal(init.body, raw);
});

test('buildFetchInit ignores caller-supplied headers/credentials/referrer and never emits browser-controlled headers', () => {
  const init = buildFetchInit({
    token: 'tok',
    body: { x: 1 },
    method: 'POST',
    credentials: 'include',
    headers: {
      Origin: 'https://evil.example',
      Referer: 'https://evil.example/x',
      'User-Agent': 'fake-agent',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      Cookie: 'sid=secret',
      'x-custom': 'nope',
    },
    referrer: 'https://evil.example',
    referrerPolicy: 'unsafe-url',
    mode: 'cors',
  });
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.mode, undefined);
  assert.equal(init.referrer, undefined);
  assert.equal(init.referrerPolicy, undefined);
  assert.deepEqual(Object.keys(init.headers).sort(), ['authorization', 'content-type']);
  for (const name of Object.keys(init.headers)) {
    assert.equal(FORBIDDEN_HEADER_NAMES.includes(name.toLowerCase()), false, name);
  }
});

test('buildFetchInit rejects non-POST methods and invalid options', () => {
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'post', 'Post', '', null, 1]) {
    assert.throws(() => buildFetchInit({ method }), /only POST/i, String(method));
  }
  for (const options of [null, [], 'POST', 42]) {
    assert.throws(() => buildFetchInit(options), TypeError);
  }
});

test('buildFetchInit rejects unserializable bodies without leaking their contents', () => {
  const circular = { label: 'SECRET-CIRCULAR' };
  circular.self = circular;
  assert.throws(
    () => buildFetchInit({ body: circular }),
    (error) => error instanceof TypeError && !String(error.message).includes('SECRET-CIRCULAR'),
  );
  assert.throws(() => buildFetchInit({ body: 10n }), TypeError);
  assert.throws(() => buildFetchInit({ body: () => 'x' }), TypeError);
  assert.throws(() => buildFetchInit({ body: Symbol('x') }), TypeError);
});

test('serializeRequestBody handles undefined, null, primitives, strings and objects', () => {
  assert.equal(serializeRequestBody(undefined), undefined);
  assert.equal(serializeRequestBody(null), 'null');
  assert.equal(serializeRequestBody(true), 'true');
  assert.equal(serializeRequestBody(0), '0');
  assert.equal(serializeRequestBody('{"already":"json"}'), '{"already":"json"}');
  assert.equal(serializeRequestBody({ a: [1, 'two'] }), '{"a":[1,"two"]}');
});

test('utf8ByteLength matches Buffer.byteLength for ASCII, CJK, emoji and lone surrogates', () => {
  const samples = ['', 'abc', '验证码', '¥€$', '😀', 'a😀b', '混合 mixed 文本', '\ud800', '\udc00', 'x\ud800y', 'x\udfffy'];
  for (const sample of samples) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, 'utf8'), JSON.stringify(sample));
  }
  assert.throws(() => utf8ByteLength(123), TypeError);
});

function sampleState(overrides = {}) {
  return {
    schemaVersion: 1,
    bestEffort: true,
    available: true,
    extensionId: 'abcdefghijklmnopabcdefghijklmnop',
    updatedAt: 1700000000123.9,
    path: '/dapp/game',
    ready: { walletButton: true, connectButton: false, entryButton: true, captchaPrompt: false },
    counts: {
      buttons: 5,
      links: 4,
      inputs: 3,
      roleButtons: 2,
      textareas: 1,
      canvases: 1,
      images: 7,
      dialogs: 0,
      forms: 1,
    },
    captcha: { detected: false, textHint: false, inputPresent: false, promptPresent: false },
    ...overrides,
  };
}

test('sanitizeStatusForStorage normalizes a full content-script state', () => {
  const state = sampleState({ captcha: { detected: true, textHint: true, inputPresent: false, promptPresent: false } });
  const out = sanitizeStatusForStorage(state, 1700000002000);
  assert.deepEqual(out, {
    schemaVersion: 1,
    bestEffort: true,
    available: true,
    extensionId: 'abcdefghijklmnopabcdefghijklmnop',
    updatedAt: 1700000000123,
    receivedAt: 1700000002000,
    path: '/dapp/game',
    ready: { walletButton: true, connectButton: false, entryButton: true, captchaPrompt: false },
    counts: { buttons: 5, links: 4, inputs: 3, roleButtons: 2, textareas: 1, canvases: 1, images: 7, dialogs: 0, forms: 1 },
    captcha: { detected: true, textHint: true, inputPresent: false, promptPresent: false },
  });
});

test('sanitizeStatusForStorage drops tokens, cookies, answers and arbitrary page text', () => {
  const wild = {
    ...sampleState(),
    updatedAt: 'not-a-number',
    path: '/dapp/game?token=SECRET_QUERY#SECRET_FRAGMENT',
    token: 'SECRET_TOKEN',
    cookie: 'sid=SECRET_COOKIE',
    answer: 'SECRET_ANSWER',
    captchaAnswer: 'SECRET_CAPTCHA_ANSWER',
    authorization: 'Bearer SECRET_AUTH',
    headers: { authorization: 'Bearer SECRET_HEADER' },
    bodyText: '{"token":"SECRET_BODY"}',
    rawText: 'SECRET_RAW_PAGE_TEXT',
    innerText: 'SECRET_INNER_TEXT 验证码',
    nested: { secret: 'SECRET_NESTED' },
    ready: { walletButton: true, connectButton: 1, entryButton: 'true', captchaPrompt: { yes: true }, extra: true },
    counts: {
      buttons: 12.9,
      links: -3,
      inputs: '5',
      roleButtons: Infinity,
      textareas: NaN,
      canvases: null,
      images: 1e12,
      dialogs: undefined,
      forms: 2,
      secretCounter: 99,
    },
    captcha: { detected: 'yes', textHint: false, inputPresent: true, promptPresent: false, raw: 'SECRET_CAPTCHA_TEXT' },
  };
  const out = sanitizeStatusForStorage(wild, 1700000003000);

  assert.equal(out.updatedAt, 1700000003000);
  assert.equal(out.receivedAt, 1700000003000);
  assert.equal(out.path, '/dapp/game');
  assert.deepEqual(out.ready, { walletButton: true, connectButton: false, entryButton: false, captchaPrompt: false });
  assert.deepEqual(out.counts, {
    buttons: 12,
    links: 0,
    inputs: 0,
    roleButtons: 0,
    textareas: 0,
    canvases: 0,
    images: 1_000_000,
    dialogs: 0,
    forms: 2,
  });
  assert.deepEqual(out.captcha, { detected: true, textHint: false, inputPresent: true, promptPresent: false });

  assert.deepEqual(Object.keys(out).sort(), [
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

  const serialized = JSON.stringify(out);
  for (const marker of [
    'SECRET',
    'token',
    'cookie',
    'answer',
    'authorization',
    'headers',
    'bodyText',
    'rawText',
    'innerText',
    'nested',
    'extra',
    'secretCounter',
    'raw',
  ]) {
    assert.equal(serialized.includes(marker), false, `leaked marker: ${marker}`);
  }
});

test('sanitizeStatusForStorage derives detected from clue flags and never keeps arbitrary captcha fields', () => {
  const onlyFlag = sanitizeStatusForStorage({
    captcha: { detected: true, textHint: false, inputPresent: false, promptPresent: false },
  });
  assert.deepEqual(onlyFlag.captcha, { detected: false, textHint: false, inputPresent: false, promptPresent: false });

  const prompt = sanitizeStatusForStorage({ captcha: { promptPresent: true } });
  assert.deepEqual(prompt.captcha, { detected: true, textHint: false, inputPresent: false, promptPresent: true });

  const input = sanitizeStatusForStorage({ captcha: { inputPresent: 1 } });
  assert.equal(input.captcha.inputPresent, false);
  assert.equal(input.captcha.detected, false);
});

test('sanitizeStatusForStorage is defensive for non-object and partial inputs', () => {
  for (const input of [undefined, null, 'text', 42, true, [], () => {}]) {
    const out = sanitizeStatusForStorage(input, 1700000004000);
    assert.deepEqual(out, {
      schemaVersion: 1,
      bestEffort: true,
      available: false,
      extensionId: null,
      updatedAt: 1700000004000,
      receivedAt: 1700000004000,
      path: '/',
      ready: { walletButton: false, connectButton: false, entryButton: false, captchaPrompt: false },
      counts: { buttons: 0, links: 0, inputs: 0, roleButtons: 0, textareas: 0, canvases: 0, images: 0, dialogs: 0, forms: 0 },
      captcha: { detected: false, textHint: false, inputPresent: false, promptPresent: false },
    });
  }
  const partial = sanitizeStatusForStorage({ available: true, ready: { walletButton: true } }, 1700000005000);
  assert.equal(partial.available, true);
  assert.equal(partial.ready.walletButton, true);
  assert.equal(partial.ready.connectButton, false);
  assert.equal(partial.extensionId, null);
  assert.equal(partial.path, '/');
  assert.equal(partial.updatedAt, 1700000005000);
});

test('sanitizeStatusForStorage bounds paths and extension ids', () => {
  for (const path of [
    'https://fatris.fans/dapp/game',
    '//evil.example/x',
    '/\\evil',
    '/bad\u0000path',
    '/bad\npath',
    '',
    'relative/path',
    123,
    null,
  ]) {
    assert.equal(sanitizeStatusForStorage({ path }).path, '/', `expected / for ${JSON.stringify(path)}`);
  }
  assert.equal(sanitizeStatusForStorage({ path: '/dapp/v9/game#frag' }).path, '/dapp/v9/game');
  assert.equal(sanitizeStatusForStorage({ path: `/dapp/${'a'.repeat(600)}` }).path.length, 512);

  for (const id of ['short', 'abcdefghijklmnopabcdefghijklmnop', 'abc_DEF-123', 123, null, '', 'has space', 'x'.repeat(129), '<script>']) {
    const out = sanitizeStatusForStorage({ extensionId: id });
    if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      assert.equal(out.extensionId, id);
    } else {
      assert.equal(out.extensionId, null, `expected null for ${String(id)}`);
    }
  }
});

test('sanitizeStatusForStorage returns fresh objects and falls back to Date.now for bad clock values', () => {
  const state = sampleState();
  const out = sanitizeStatusForStorage(state);
  assert.notEqual(out, state);
  assert.notEqual(out.ready, state.ready);
  assert.notEqual(out.counts, state.counts);
  assert.notEqual(out.captcha, state.captcha);
  out.ready.walletButton = false;
  out.counts.buttons = 999;
  assert.equal(state.ready.walletButton, true);
  assert.equal(state.counts.buttons, 5);

  const before = Date.now();
  const fallback = sanitizeStatusForStorage({ updatedAt: -1 }, NaN);
  const after = Date.now();
  assert.ok(fallback.receivedAt >= before && fallback.receivedAt <= after);
  assert.ok(fallback.updatedAt >= before && fallback.updatedAt <= after);
});
