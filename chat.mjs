import { rateError, RequestError, responseJson, responseText } from './upstream.mjs';

const invalid = () => new RequestError(400, 'INVALID_CHAT', '对话请求包含无效的消息或工具');
const protocol = () => new RequestError(502, 'CHAT_PROTOCOL', 'Grok Build 未返回完整的对话结果');

function contentFor(role, value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw invalid();
  return value.map(part => {
    if (typeof part?.text === 'string' && ['text', 'input_text', 'output_text'].includes(part.type)) {
      return { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text };
    }
    if (role === 'user' && part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
      return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail };
    }
    throw invalid();
  });
}

export function chatPayload(body, model, responses) {
  if (responses) return { store: false, ...body, model };
  const { messages, tools, tool_choice, response_format, reasoning_effort } = body;
  if (!Array.isArray(messages) || !messages.length) throw invalid();
  const input = [];
  for (const msg of messages) {
    if (!msg) throw invalid();
    const { role, content, tool_calls } = msg;
    if (role === 'tool' && typeof msg.tool_call_id === 'string') {
      input.push({ type: 'function_call_output', call_id: msg.tool_call_id,
        output: typeof content === 'string' ? content : JSON.stringify(content ?? '') });
      continue;
    }
    if (!['system', 'developer', 'user', 'assistant'].includes(role)) throw invalid();
    if (content != null) input.push({ type: 'message', role, content: contentFor(role, content) });
    for (const call of tool_calls ?? []) {
      if (role !== 'assistant' || call?.type !== 'function' || typeof call.id !== 'string' ||
          typeof call.function?.name !== 'string' || typeof call.function.arguments !== 'string') throw invalid();
      input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  if (!input.length) throw invalid();
  const payload = { model, input, store: body.store ?? false, stream: body.stream === true };
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'metadata', 'service_tier', 'user']) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max !== undefined) payload.max_output_tokens = max;
  if (reasoning_effort) payload.reasoning = { effort: reasoning_effort };
  if (tools !== undefined) {
    if (!Array.isArray(tools)) throw invalid();
    payload.tools = tools.map(tool => {
      if (tool?.type !== 'function' || typeof tool.function?.name !== 'string') throw invalid();
      return { ...tool.function, type: 'function' };
    });
  }
  if (tool_choice !== undefined) {
    payload.tool_choice = typeof tool_choice === 'string' ? tool_choice
      : { type: 'function', name: tool_choice?.function?.name };
  }
  if (response_format?.type === 'json_schema') {
    payload.text = { format: { ...response_format.json_schema, type: 'json_schema' } };
  } else if (response_format?.type === 'json_object' || response_format?.type === 'text') {
    payload.text = { format: { type: response_format.type } };
  }
  return payload;
}

function usage(value) {
  if (!value) return undefined;
  return {
    prompt_tokens: value.input_tokens, completion_tokens: value.output_tokens, total_tokens: value.total_tokens,
    prompt_tokens_details: value.input_tokens_details, completion_tokens_details: value.output_tokens_details,
  };
}

function failure(data, headers, hasOutput = false) {
  if (!hasOutput && /rate.limit|resource.exhausted|weekly|usage_pool_exhausted/i.test(JSON.stringify(data))) {
    throw rateError(headers, JSON.stringify(data));
  }
  throw protocol();
}

function envelope(data, model) {
  return { id: data.id, created: data.created_at ?? Math.floor(Date.now() / 1000), model: data.model ?? model };
}

function finish(data, hasTools) {
  if (data.status === 'incomplete') {
    return data.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
  }
  return hasTools ? 'tool_calls' : 'stop';
}

function chatJson(data, model, headers) {
  if (data?.error || data?.status === 'failed') failure(data, headers);
  if (!Array.isArray(data?.output) && typeof data?.output_text !== 'string') throw protocol();
  const message = { role: 'assistant', content: '' };
  const calls = [];
  for (const item of data.output ?? []) {
    if (item?.type === 'message') {
      for (const part of item.content ?? []) {
        if (part?.type === 'output_text') message.content += part.text ?? '';
        if (part?.type === 'refusal') message.refusal = (message.refusal ?? '') + (part.refusal ?? '');
      }
    } else if (item?.type === 'function_call') {
      calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    }
  }
  if (!message.content) message.content = data.output_text || (calls.length || message.refusal ? null : '');
  if (calls.length) message.tool_calls = calls;
  return {
    ...envelope(data, model), object: 'chat.completion',
    choices: [{ index: 0, message, finish_reason: finish(data, calls.length) }],
    usage: usage(data.usage),
  };
}

function* events(raw) {
  for (const frame of raw.replace(/\r\n?/g, '\n').split('\n\n')) {
    const value = frame.split('\n').filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!value || value === '[DONE]') continue;
    try { yield JSON.parse(value); }
    catch { throw protocol(); }
  }
}

function chatStream(raw, model, headers, includeUsage) {
  const chunks = [];
  const calls = new Map();
  let meta;
  let completed = false;
  const chunk = (delta, reason = null) => chunks.push('data: ' + JSON.stringify({
    ...meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }],
  }) + '\n\n');

  for (const event of events(raw)) {
    if (event?.type === 'error' || event?.type === 'response.failed') failure(event, headers, chunks.length > 1);
    if (!meta) {
      meta = envelope(event?.response ?? {}, model);
      chunk({ role: 'assistant', content: '' });
    }
    if (event.type === 'response.output_text.delta') chunk({ content: event.delta });
    if (event.type === 'response.refusal.delta') chunk({ refusal: event.delta });
    if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
      const index = calls.size;
      calls.set(event.output_index, index);
      chunk({ tool_calls: [{ index, id: event.item.call_id, type: 'function',
        function: { name: event.item.name, arguments: event.item.arguments || '' } }] });
    }
    if (event.type === 'response.function_call_arguments.delta' && calls.has(event.output_index)) {
      chunk({ tool_calls: [{ index: calls.get(event.output_index), function: { arguments: event.delta } }] });
    }
    if (['response.completed', 'response.incomplete'].includes(event.type)) {
      const data = event.response ?? {};
      chunk({}, finish(data, calls.size));
      if (includeUsage && data.usage) {
        chunks.push('data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk',
          choices: [], usage: usage(data.usage) }) + '\n\n');
      }
      completed = true;
      break;
    }
  }
  if (!completed) throw protocol();
  return [...chunks, 'data: [DONE]\n\n'];
}

export async function chatResult(response, body, model, responses) {
  const isSse = response.headers.get('content-type')?.includes('text/event-stream');
  if (!isSse) {
    const data = await responseJson(response);
    if (data?.error || data?.status === 'failed') failure(data, response.headers);
    return { status: 200, body: responses ? data : chatJson(data, model, response.headers) };
  }
  const raw = await responseText(response, 4 * 1024 * 1024);
  if (body.stream && !responses) {
    return { status: 200, chunks: chatStream(raw, model, response.headers, body.stream_options?.include_usage) };
  }
  let final;
  let hasOutput = false;
  for (const event of events(raw)) {
    if (event?.type === 'error' || event?.type === 'response.failed') failure(event, response.headers, hasOutput);
    if (/^response\.(?:output_text|function_call_arguments)\.delta$/.test(event?.type)) hasOutput = true;
    if (['response.completed', 'response.incomplete'].includes(event?.type)) final = event.response;
  }
  if (!final) throw protocol();
  if (body.stream) return { status: 200, chunks: [raw] };
  return { status: 200, body: responses ? final : chatJson(final, model, response.headers) };
}
