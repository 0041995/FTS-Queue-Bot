import { FatrisError } from '../errors.mjs';

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 4 * 1024 * 1024;

/**
 * Parse the documented CAPTCHA_REQUIRED details (imageDataUrl/captchaId/prompt).
 * Returns decoded bytes only in memory; callers must never log or persist the answer.
 */
export function parseCaptchaDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', 'CAPTCHA_REQUIRED 缺少 details');
  }
  const rawUrl = details.imageDataUrl;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_DATA_URL_CHARS) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 imageDataUrl 缺失或过大');
  }
  const m = rawUrl.match(IMAGE_DATA_URL_RE);
  if (!m) throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 imageDataUrl 不是受支持的 base64 图片');
  const mimeType = `image/${m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase()}`;
  const b64 = m[2].replace(/\s+/g, '');
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 base64 数据无效');
  }
  let imageBytes;
  try {
    imageBytes = Buffer.from(b64, 'base64');
  } catch (err) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码图片解码失败', { cause: err });
  }
  if (imageBytes.length === 0 || imageBytes.length > MAX_IMAGE_BYTES) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码图片为空或超过 2MB 限制');
  }
  if (typeof details.captchaId !== 'string' && typeof details.captchaId !== 'number') {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 captchaId 缺失');
  }
  const captchaId = String(details.captchaId);
  if (!captchaId || captchaId.length > 200) throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 captchaId 无效');
  if (typeof details.prompt !== 'string' || details.prompt.length > 500) {
    throw new FatrisError('CAPTCHA_DETAILS_INVALID', '验证码 prompt 缺失或过长');
  }
  return {
    captchaId,
    prompt: details.prompt,
    imageDataUrl: `data:${mimeType};base64,${b64}`,
    imageBytes,
    mimeType,
    byteLength: imageBytes.length,
  };
}

/** /captcha/refresh may return the details object directly (as the live frontend assumes) or nest it. */
export function normalizeCaptchaResponse(payload) {
  if (payload == null) throw new FatrisError('CAPTCHA_REFRESH_INVALID', '刷新验证码返回为空');
  const candidate = payload.details ?? payload.captcha ?? payload;
  return parseCaptchaDetails(candidate);
}

export function sanitizeCaptchaForState(challenge) {
  return {
    captchaId: challenge.captchaId,
    prompt: challenge.prompt,
    mimeType: challenge.mimeType,
    byteLength: challenge.byteLength,
  };
}

export function extensionForMime(mimeType) {
  switch (mimeType) {
    case 'image/png': return 'png';
    case 'image/jpeg': return 'jpg';
    case 'image/gif': return 'gif';
    case 'image/webp': return 'webp';
    case 'image/bmp': return 'bmp';
    case 'image/svg+xml': return 'svg';
    default: return 'img';
  }
}

