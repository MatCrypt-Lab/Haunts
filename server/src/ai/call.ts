import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket as PhoneSocket } from 'ws';
import {
  aiCallMessage,
  CALL_SAMPLE_RATE,
  cellToLatLng,
  CITIES,
  type AiCallEvent,
  type AiCallMessage,
  type AiPlace,
  type AiRoute,
} from '@unfog/core';
import type { AppContext } from '../app';
import { HttpError } from '../errors';
import { loadContext } from '../services/context';
import { CALL_PROMPT, contextLine, isPhoneTool, newState, openState, parseReply, phoneInput, runServerTool, seal, TOOLS, type AgentState, type ToolDeps } from './agent';

/**
 * Live voice calls. The phone streams its microphone here and this relays it to Deepgram's Voice
 * Agent, which listens, thinks and speaks. The Deepgram key stays on the server, server tools run
 * here, and private-memory tools are passed to the phone. No audio is stored.
 */

const MAX_CALL_MS = 10 * 60_000;
const DAILY_CALL_MS = 30 * 60_000;
const START_WITHIN_MS = 15_000;
/** Map searches can take ten seconds. Silence on a call that long sounds like a dropped line. */
const QUIET_MS = 1500;

const FUNCTIONS = TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema }));
/** Local names the recogniser would otherwise mishear. */
const KEYTERMS = ['Haunts', ...CITIES.flatMap((c) => [c.name, ...c.neighbourhoods.map((n) => n.name)])].slice(0, 100);

type Said = { role: 'user' | 'assistant'; content: string };

/** The recent chat as plain text, so a call picks up where the chat left off. */
function history(s: AgentState): Said[] {
  return s.messages
    .flatMap((m): Said[] => {
      const text = typeof m.content === 'string' ? m.content : (m.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');
      const content = m.role === 'user' ? text.replace(/^\[Context:.*\]\n/, '') : parseReply(text).message;
      return content.trim() && m.role !== 'system' ? [{ role: m.role, content }] : [];
    })
    .slice(-12);
}

/** Records what was said, joining the sentences of one turn. */
function remember(s: AgentState, role: Said['role'], text: string): void {
  const last = s.messages.at(-1);
  if (last?.role === role && typeof last.content === 'string') last.content += ` ${text}`;
  else s.messages.push({ role, content: text });
}

function settings(s: AgentState, context: string, past: Said[]) {
  return {
    type: 'Settings',
    // Keeps calls out of Deepgram's model training.
    mip_opt_out: true,
    audio: {
      input: { encoding: 'linear16', sample_rate: CALL_SAMPLE_RATE },
      output: { encoding: 'linear16', sample_rate: CALL_SAMPLE_RATE, container: 'none' },
    },
    agent: {
      ...(past.length ? { context: { messages: past.map((m) => ({ type: 'History', ...m })) } } : {}),
      listen: { provider: { type: 'deepgram', version: 'v2', model: 'flux-general-en', keyterms: KEYTERMS } },
      think: { provider: { type: 'anthropic', model: 'claude-haiku-5-5' }, prompt: `${CALL_PROMPT}\n\n${context}`, functions: FUNCTIONS },
      speak: { provider: { type: 'deepgram', model: 'aura-2-thalia-en' } },
      greeting: past.length ? "Hey, I'm listening. Go on." : "Hey, it's Haunts. What are you up for?",
    },
  };
}

type CallDeps = { key: string; url: string; maxMs: number; load: () => Promise<ToolDeps>; onEnd: () => void; warn: (msg: string) => void };

/** Runs one call until either side hangs up. Returns a function that ends it. */
function runCall(phone: PhoneSocket, c: CallDeps): (reason: string) => void {
  let d: ToolDeps | null = null;
  let s: AgentState | null = null;
  let agent: WebSocket | null = null;
  let live = false;
  let over = false;
  const shown = new Set<string>();

  const send = (e: AiCallEvent) => {
    if (phone.readyState === phone.OPEN) phone.send(JSON.stringify(e));
  };
  const finish = (reason: string | null) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    agent?.close();
    send({ type: 'ended', reason, state: d && s ? seal(d, s) : null });
    phone.close();
    c.onEnd();
  };
  let timer = setTimeout(() => finish('The call did not start. Try again.'), START_WITHIN_MS);

  /** Places named out loud and new routes, for the cards in the chat. Each is sent once. */
  const cards = (text: string): { places: AiPlace[]; routes: AiRoute[] } => {
    const heard = text.toLowerCase();
    const fresh = <T extends { id: string }>(all: Record<string, T>, ok: (x: T) => boolean) => Object.values(all).filter((x) => !shown.has(x.id) && ok(x));
    const out = { places: fresh(s!.places, (p) => heard.includes(p.name.toLowerCase())), routes: fresh(s!.routes, () => true) };
    for (const x of [...out.places, ...out.routes]) shown.add(x.id);
    return out;
  };

  const answer = (id: string, name: string, content: string) => {
    if (!over) agent?.send(JSON.stringify({ type: 'FunctionCallResponse', id, name, content }));
  };
  /** Whether the user has heard anything since they last spoke. */
  let answered = true;
  const asked = new Map<string, string>();
  const callTool = async (f: { id: string; name: string; arguments: string }) => {
    try {
      // The voice model writes an empty field as two quote marks.
      const input = JSON.parse(f.arguments || '{}', (_k, v: unknown) => (v === '""' ? '' : v)) as Record<string, unknown>;
      if (isPhoneTool(f.name)) {
        asked.set(f.id, f.name);
        send({ type: 'tool', call: { id: f.id, name: f.name, input: phoneInput(s!, f.name, input) } });
        return;
      }
      const quiet = setTimeout(() => {
        if (answered || over) return;
        answered = true;
        agent!.send(JSON.stringify({ type: 'InjectAgentMessage', message: "One moment, I'm looking." }));
      }, QUIET_MS);
      const out = await runServerTool(d!, s!, f.name, input).finally(() => clearTimeout(quiet));
      answer(f.id, f.name, typeof out === 'string' ? out : JSON.stringify(out));
    } catch (err) {
      answer(f.id, f.name, err instanceof Error ? err.message : 'Tool failed');
    }
  };

  type AgentEvent = { type: string; role?: Said['role']; content?: string; description?: string; code?: string; functions?: { id: string; name: string; arguments: string; client_side: boolean }[] };
  const onAgent = (m: AgentEvent) => {
    switch (m.type) {
      case 'SettingsApplied':
        live = true;
        return send({ type: 'ready' });
      case 'UserStartedSpeaking':
        return send({ type: 'interrupt' });
      case 'ConversationText':
        if (!m.role || !m.content) return;
        answered = m.role === 'assistant';
        remember(s!, m.role, m.content);
        return send({ type: 'said', role: m.role, text: m.content, ...(m.role === 'assistant' ? cards(m.content) : { places: [], routes: [] }) });
      case 'FunctionCallRequest':
        for (const f of m.functions ?? []) if (f.client_side) void callTool(f);
        return;
      case 'Warning':
        return c.warn(`${m.code}: ${m.description}`);
      case 'Error':
        c.warn(`${m.code}: ${m.description}`);
        return finish('The call dropped. Try again.');
    }
  };

  const start = async (m: Extract<AiCallMessage, { type: 'start' }>) => {
    d = await c.load();
    if (over) return;
    s = newState(d.ctx.userId, null);
    if (m.state) {
      try {
        const saved = openState(d.secret, m.state, d.ctx.userId);
        if (!saved.waitingFor.length) s = saved;
      } catch {
        // Too old to continue: the call starts fresh, as the chat does.
      }
    }
    // shortcut: the block is read once per call, refresh it if calls grow past 10 minutes.
    if (m.cell) s.origin = cellToLatLng(m.cell);
    const past = history(s);
    const context = contextLine(d.ctx, m.localTime, s.origin, m.cell);
    s.messages.push({ role: 'user', content: [{ type: 'text', text: `${context}\n(I started a voice call.)` }] });
    for (const id of [...Object.keys(s.places), ...Object.keys(s.routes)]) shown.add(id);
    const hello = JSON.stringify(settings(s, context, past));

    agent = new WebSocket(c.url, ['token', c.key]);
    agent.binaryType = 'arraybuffer';
    agent.onmessage = (e: MessageEvent) => {
      if (over) return;
      if (typeof e.data !== 'string') return void (phone.readyState === phone.OPEN && phone.send(Buffer.from(e.data as ArrayBuffer)));
      const msg = JSON.parse(e.data) as AgentEvent;
      if (msg.type === 'Welcome') agent!.send(hello);
      else onAgent(msg);
    };
    agent.onerror = () => {
      c.warn('voice agent connection failed');
      finish('The call could not connect. Try again.');
    };
    agent.onclose = () => finish('The call dropped. Try again.');
    clearTimeout(timer);
    timer = setTimeout(() => finish('That is the longest a call can be. Call again to carry on.'), c.maxMs);
  };

  phone.on('message', (data: Buffer, isBinary: boolean) => {
    if (over) return;
    if (isBinary) {
      if (live) agent!.send(new Uint8Array(data));
      return;
    }
    let m: AiCallMessage;
    try {
      m = aiCallMessage.parse(JSON.parse(data.toString()));
    } catch {
      return finish('Something went wrong with this call.');
    }
    if (m.type === 'end') return finish(null);
    if (m.type === 'tool-result') {
      const name = asked.get(m.id);
      if (name && asked.delete(m.id)) answer(m.id, name, m.output);
      return;
    }
    if (d) return;
    start(m).catch((err: unknown) => {
      c.warn(err instanceof Error ? err.message : 'call failed to start');
      finish('The call could not start. Try again.');
    });
  });
  phone.on('close', () => finish(null));
  phone.on('error', () => finish(null));
  return finish;
}

export async function registerCallRoute(app: FastifyInstance, c: AppContext): Promise<void> {
  const key = c.config.deepgramApiKey;
  // The start message can carry a chat with photos in it.
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } });
  /** A second call from the same account ends the first, for example after the phone lost signal. */
  const open = new Map<string, (reason: string) => void>();
  // shortcut: kept in memory, so a restart resets it. Move it to the database with more than one server.
  const used = new Map<string, { day: string; ms: number }>();

  app.get(
    '/ai/call',
    {
      websocket: true,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preHandler: async (req) => {
        c.requireUser(req);
        if (!key) throw new HttpError(503, 'calls_unavailable', 'Voice calls are not set up on this server.');
      },
    },
    (phone, req) => {
      const userId = c.requireUser(req);
      open.get(userId)?.('You started another call.');
      const day = c.now().toISOString().slice(0, 10);
      const before = used.get(userId);
      const spent = before?.day === day ? before.ms : 0;
      if (spent >= DAILY_CALL_MS) {
        phone.send(JSON.stringify({ type: 'ended', reason: 'You have used today’s 30 minutes of calls. You can still type.', state: null } satisfies AiCallEvent));
        return phone.close();
      }
      const began = Date.now();
      const end = runCall(phone, {
        key: key!,
        url: c.callUrl,
        maxMs: Math.min(MAX_CALL_MS, DAILY_CALL_MS - spent),
        load: async () => ({ db: c.db, fetch: c.fetch, ctx: await loadContext(c.db, userId, c.now()), secret: c.config.aiStateSecret }),
        onEnd: () => {
          used.set(userId, { day, ms: spent + Date.now() - began });
          if (open.get(userId) === end) open.delete(userId);
        },
        warn: (msg) => req.log.warn({ msg: `voice call: ${msg}` }),
      });
      open.set(userId, end);
    },
  );
}
