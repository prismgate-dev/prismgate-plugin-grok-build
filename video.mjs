import { RequestError, responseJson } from './upstream.mjs';

export const VIDEO_MODEL = 'grok-imagine-video-1.5';
const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'];
const resolutions = ['480p', '720p', '1080p'];
const invalid = message => { throw new RequestError(400, 'INVALID_VIDEO', message); };

function imageSource(value) {
  const url = typeof value === 'string' ? value : value?.image_url ?? value?.url;
  if (typeof url !== 'string' || !/^(?:https:\/\/|data:image\/(?:png|jpeg|webp);base64,)/i.test(url)) {
    invalid('输入图片须使用 HTTPS URL 或 PNG、JPEG、WebP 数据 URI');
  }
  return { image_url: url };
}

export function videoPayload(body, config) {
  const inputImage = body.image ?? body.image_url;
  const references = body.reference_images ?? body.reference_image_urls ?? [];
  const audios = body.reference_audios ?? [];
  if (!Array.isArray(references) || references.length > 8 || !Array.isArray(audios) || audios.length > 3) {
    invalid('视频最多支持 8 张参考图和 3 个参考音色');
  }
  const referenceMode = references.length > 0 || audios.length > 0;
  if (inputImage != null && referenceMode) invalid('首帧与参考图或参考音色不能同时使用');
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt && inputImage == null) invalid('请输入视频提示词');
  const duration = body.duration ?? body.seconds ?? config.defaultVideoDuration ?? 6;
  const aspect_ratio = body.aspect_ratio ?? config.defaultVideoAspectRatio ?? '16:9';
  const configuredResolution = config.defaultVideoResolution ?? '720p';
  const resolution = body.resolution ?? (referenceMode && configuredResolution === '1080p' ? '720p' : configuredResolution);
  if (!Number.isInteger(duration) || duration < 1 || duration > 15 || !ratios.includes(aspect_ratio) ||
      !resolutions.includes(resolution) || (referenceMode && resolution === '1080p')) {
    invalid('视频时长、宽高比或分辨率不受支持，参考模式最高为 720p');
  }
  return {
    model: VIDEO_MODEL, duration, aspect_ratio, resolution,
    ...(prompt && { prompt }),
    ...(inputImage != null && { image: imageSource(inputImage) }),
    ...(references.length && { reference_images: references.map(imageSource) }),
    ...(audios.length && { reference_audios: audios.map(value => {
      const id = typeof value === 'string' ? value : value?.voice_id;
      if (typeof id !== 'string' || !id.trim()) invalid('参考音色须提供 voice_id');
      return { voice_id: id.trim() };
    }) }),
  };
}

export function videoId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id) ? id : null;
}

export async function videoCreated(response) {
  const data = await responseJson(response);
  const id = videoId(data?.request_id ?? data?.id ?? data?.data?.request_id ?? data?.data?.id);
  if (!id || data.error) throw new RequestError(502, 'SUBMISSION_UNKNOWN', 'Grok Build 未返回可核实的视频任务编号');
  return { status: 202, remote: id, state: 'processing', body: { status: 'processing' } };
}

function assetUrl(value) {
  try {
    const url = new URL(value);
    const trusted = ['x.ai', 'grok.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host));
    return url.protocol === 'https:' && trusted && !url.username && !url.password && !url.port ? url.href : null;
  } catch {
    return null;
  }
}

function extractVideo(root) {
  const values = [root, root?.data, root?.video, root?.output, root?.result,
    root?.data?.video, root?.data?.output,
    ...(Array.isArray(root?.data) ? root.data : []),
    ...(Array.isArray(root?.data?.data) ? root.data.data : [])];
  for (const value of values) {
    const url = assetUrl(value?.video_url ?? value?.url);
    if (url) return url;
  }
  return null;
}

export async function videoStatus(response, remote) {
  const root = await responseJson(response);
  const data = root?.data && !Array.isArray(root.data) ? root.data : root;
  const state = String(data?.status ?? data?.state ?? '').toLowerCase();
  if (['cancelled', 'canceled'].includes(state)) return { status: 200, remote, state: 'cancelled', body: {} };
  if (root?.error || data?.error || ['failed', 'error'].includes(state)) {
    return { status: 200, remote, state: 'failed', body: { error: 'Grok Build 视频生成失败' } };
  }
  const url = extractVideo(root);
  if (url) return { status: 200, remote, state: 'succeeded', body: { videos: [{ url, mime: 'video/mp4' }] } };
  if (['completed', 'succeeded', 'success', 'ready', 'done'].includes(state)) {
    return { status: 200, remote, state: 'failed', body: { error: 'Grok Build 未返回可信的视频地址' } };
  }
  const progress = Number(data?.progress);
  return { status: 200, remote, state: 'processing', body: Number.isFinite(progress) ? { progress } : {} };
}
