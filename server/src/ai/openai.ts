import { HttpError } from '../errors';
import type { AiModel, BetaMessage, CreateParams } from './claude';

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type ChatMessage = Record<string, unknown> & { role: string };
type Completion = {
  id: string;
  choices: { finish_reason: string; message: { content: string | null; refusal?: string | null; tool_calls?: ToolCall[] } }[];
};

/** Waits of 1, 2, 4 and 8 seconds: long enough to ride out a short burst limit. */
const RETRIES = 4;

/** Runs the app's Claude-shaped requests on any OpenAI-compatible chat completions API. */
export function createOpenAiModel(o: { apiKey: string; baseUrl: string; model: string }): AiModel {
  return {
    model: o.model,
    create: async (params) => {
      const body = JSON.stringify({ ...toChatRequest(params), model: o.model });
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(`${o.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok) return toMessage((await res.json()) as Completion, o.model);
        const detail = (await res.text()).slice(0, 500);
        if (attempt >= RETRIES || (res.status !== 429 && res.status < 500)) {
          if (res.status === 429) throw new HttpError(503, 'ai_busy', 'The AI is busy right now. Try again in a minute.');
          throw new Error(`AI provider answered ${res.status}: ${detail}`);
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    },
  };
}

export function toChatRequest(p: CreateParams): Record<string, unknown> {
  const messages: ChatMessage[] = [];
  if (p.system) messages.push({ role: 'system', content: p.system });
  for (const m of p.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : (m.content ?? []);
    const parts: Record<string, unknown>[] = [];
    const calls: ToolCall[] = [];
    for (const b of blocks) {
      if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && b.source.type === 'base64') {
        parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      } else if (b.type === 'tool_use') {
        calls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) } });
      } else if (b.type === 'tool_result') {
        const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
        messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${text}` : text });
      }
    }
    if (m.role === 'assistant') {
      messages.push({ role: 'assistant', content: parts.map((x) => x.text).join('') || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (parts.length) messages.push({ role: 'user', content: parts });
  }
  const format = p.output_config?.format;
  return {
    messages,
    max_completion_tokens: p.max_tokens,
    ...(p.tools?.length
      ? { tools: p.tools.map((t) => 'input_schema' in t && { type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema, strict: true } }) }
      : {}),
    ...(format ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: format.schema } } } : {}),
  };
}

const STOP: Record<string, BetaMessage['stop_reason']> = { tool_calls: 'tool_use', length: 'max_tokens', content_filter: 'refusal' };

export function toMessage(c: Completion, model: string): BetaMessage {
  const choice = c.choices[0];
  if (!choice) throw new HttpError(502, 'ai_empty', 'The AI sent no answer. Try again.');
  const { content, refusal, tool_calls: calls } = choice.message;
  return {
    id: c.id,
    type: 'message',
    role: 'assistant',
    model,
    content: [
      ...(content ? [{ type: 'text', text: content, citations: null }] : []),
      ...(calls ?? []).map((t) => ({ type: 'tool_use', id: t.id, name: t.function.name, input: JSON.parse(t.function.arguments || '{}') as unknown })),
    ],
    stop_reason: refusal ? 'refusal' : calls?.length ? 'tool_use' : (STOP[choice.finish_reason] ?? 'end_turn'),
    stop_sequence: null,
  } as unknown as BetaMessage;
}
