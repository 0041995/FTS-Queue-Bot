import { FatrisError } from '../errors.mjs';

export const PERMIT_API_PATHS = Object.freeze(['/challenge', '/session', '/permit', '/captcha/refresh']);

/**
 * Headers explicitly constructed by the system script / page bridge.
 * We never fabricate Origin, Referer, Sec-Fetch-* or User-Agent. A real page request gets those
 * from the browser; Node fetch gets only these minimal headers (Termux/CDP-only fallback).
 */
export function buildMinimalHeaders({ token = null } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

export function isAllowedPermitPath(pathname) {
  if (typeof pathname !== 'string') return false;
  const noQuery = pathname.split('?')[0];
  return PERMIT_API_PATHS.includes(noQuery);
}

export function assertAllowedPermitPath(pathname) {
  if (!isAllowedPermitPath(pathname)) throw new FatrisError('PERMIT_PATH_NOT_ALLOWED', `不允许的许可接口路径：${String(pathname).slice(0, 80)}`);
  return pathname;
}

export function parseMaybeJson(text) {
  if (typeof text !== 'string') return text;
  try { return JSON.parse(text); } catch { return text; }
}

export function joinPermitUrl(baseUrl, pathname) {
  assertAllowedPermitPath(pathname);
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `${base}${path}`;
}

export async function readResponsePayload(response) {
  const text = await response.text();
  return parseMaybeJson(text);
}

