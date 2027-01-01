import { RequestError, responseJson } from './upstream.mjs';

export const IMAGE_MODELS = [
  { id: 'grok-imagine-image', title: 'Grok Imagine Image' },
  { id: 'grok-imagine-image-pro', title: 'Grok Imagine Image Pro' },
];
export const IMAGE_MODEL_IDS = new Set(IMAGE_MODELS.map(m => m.id));
const ratios = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '2:1', '1:2'];
const invalid = message => { throw new RequestError(400, 'INVALID_IMAGE', message); };

function imageSource(value) {
  const url = typeof value === 'string' ? value : value?.image_url ?? value?.url;
  if (typeof url !== 'string' || !/^(?:https:\/\/|data:image\/(?:png|jpeg|webp);base64,)/i.test(url)) {
    invalid('参考图片须使用 HTTPS URL 或 PNG、JPEG、WebP 数据 URI');
  }
  return url;
}

export function imagePayload(body, model, config = {}) {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) invalid('请输入图片提示词');
  const n = Number(body.n ?? config.defaultImageCount ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 4) invalid('生图张数须为 1 到 4 的整数');
  const aspect_ratio = body.aspect_ratio ?? config.defaultImageAspectRatio ?? '1:1';
  if (aspect_ratio && !ratios.includes(aspect_ratio)) invalid('不支持的图片宽高比');
  const inputImage = body.image ?? body.image_url;
  const isEdit = inputImage != null;
  const payload = {
    model: IMAGE_MODEL_IDS.has(model) ? model : IMAGE_MODELS[0].id,
    prompt,
    n,
    ...(aspect_ratio && { aspect_ratio }),
    ...(isEdit && { image: { url: imageSource(inputImage) } }),
  };
  return { path: isEdit ? '/images/edits' : '/images/generations', payload };
}

function safeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(value)) return value;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

export async function imageResult(response) {
  const json = await responseJson(response);
  const raw = Array.isArray(json?.data) ? json.data : [];
  const data = [];
  const images = [];
  for (const item of raw) {
    const url = safeImageUrl(item?.url);
    const b64 = typeof item?.b64_json === 'string' && item.b64_json.trim() ? item.b64_json.trim() : null;
    if (url) {
      data.push({ url, ...(item?.mime_type ? { mime_type: item.mime_type } : {}) });
      images.push(url);
    } else if (b64) {
      const mime = typeof item?.mime_type === 'string' && item.mime_type.startsWith('image/') ? item.mime_type : 'image/jpeg';
      data.push({ b64_json: b64, mime_type: mime });
      images.push(`data:${mime};base64,${b64}`);
    }
  }
  if (!data.length) throw new RequestError(502, 'EMPTY_IMAGE', 'Grok Build 未返回有效图片结果');
  return {
    status: 200,
    body: { created: Math.floor(Date.now() / 1000), data, images },
  };
}
