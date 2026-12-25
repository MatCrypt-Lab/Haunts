import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { latLngToCell, type AiCallEvent, type AiTurn } from '@unfog/core';
import type { AiModel, BetaMessage, CreateParams } from '../src/ai/claude';
import { bearer, clock, createHarness, KORAMANGALA, newUser, resetData, type Harness } from './helpers';

const localTime = '2026-10-14T11:30:00+05:30';
const cell = latLngToCell(KORAMANGALA);
const cafe = { type: 'node', id: 42, lat: 12.9356, lon: 77.6249, tags: { name: 'Third Wave Coffee', amenity: 'cafe' } };

const chatRequests: CreateParams[] = [];
const ai: AiModel = {
  model: 'fake',
  create: async (p) => {
    chatRequests.push(structuredClone(p));
    const text = JSON.stringify({ message: 'About 300 metres.', place_ids: ['n42'], route_ids: [], itinerary: [], suggestions: [] });
    return { content: [{ type: 'text', text }], stop_reason: 'end_turn' } as unknown as BetaMessage;
  },
};

/** One side of a socket, with everything it received. */
class Peer {
  readonly got: Record<string, any>[] = [];
  readonly audio: Buffer[] = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer, binary) => void (binary ? this.audio.push(data) : this.got.push(JSON.parse(data.toString()))));
    ws.on('error', () => {});
  }
  send(v: unknown) {
    this.ws.send(JSON.stringify(v));
  }
  async next(type: string, n = 1): Promise<Record<string, any>> {
    return until(() => this.got.filter((m) => m.type === type)[n - 1], type);
  }
}
async function until<T>(get: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

let h: Harness;
let port: number;
let deepgram: WebSocketServer;
let agents: Peer[] = [];
let slowMap = 0;

beforeAll(async () => {
  deepgram = new WebSocketServer({ port: 0 });
  await once(deepgram, 'listening');
  deepgram.on('connection', (ws, req) => {
    expect(req.headers['sec-websocket-protocol']).toBe('token, test-key');
    const p = new Peer(ws);
    agents.push(p);
    p.send({ type: 'Welcome' });
  });
  const fetch = (async () => {
    await new Promise((r) => setTimeout(r, slowMap));
    return new Response(JSON.stringify({ elements: [cafe] }));
  }) as unknown as typeof globalThis.fetch;
  h = await createHarness({ ai, fetch, callUrl: `ws://localhost:${(deepgram.address() as AddressInfo).port}` });
  await h.app.listen({ port: 0, host: '127.0.0.1' });
  port = (h.app.server.address() as AddressInfo).port;
});
afterAll(async () => {
  await h.app.close();
  await h.db.end();
  deepgram.close();
});
beforeEach(async () => {
  await resetData(h.db);
  agents = [];
  chatRequests.length = 0;
});

const dial = (token?: string) => new Peer(new WebSocket(`ws://127.0.0.1:${port}/ai/call`, token ? { headers: bearer(token) } : {}));

async function connect(token: string, extra: object = {}): Promise<{ phone: Peer; agent: Peer }> {
  const n = agents.length;
  const phone = dial(token);
  await once(phone.ws, 'open');
  phone.send({ type: 'start', cell, localTime, ...extra });
  const agent = await until(() => agents[n], 'the agent to be dialled');
  await agent.next('Settings');
  agent.send({ type: 'SettingsApplied' });
  await phone.next('ready');
  return { phone, agent };
}

describe('voice call', () => {
  it('needs a signed-in user', async () => {
    const [, res] = await once(dial().ws, 'unexpected-response');
    expect(res.statusCode).toBe(401);
  });

  it('relays speech both ways, runs tools in the right place, and hands the talk to the chat', async () => {
    const u = await newUser(h.app, 'asha');
    const { phone, agent } = await connect(u.token);

    const s = agent.got[0]!;
    expect(s.mip_opt_out).toBe(true);
    expect(s.agent.think.prompt).toContain(cell);
    expect(s.agent.think.prompt).not.toContain('12.93');
    expect(JSON.stringify(s)).not.toContain('test-key');

    phone.ws.send(Buffer.from([1, 2, 3, 4]));
    expect((await until(() => agent.audio[0], 'mic audio')).equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
    agent.ws.send(Buffer.from([5, 6]));
    expect((await until(() => phone.audio[0], 'speech')).equals(Buffer.from([5, 6]))).toBe(true);

    agent.send({ type: 'UserStartedSpeaking' });
    await phone.next('interrupt');
    agent.send({ type: 'ConversationText', role: 'user', content: 'Any cafe near me?' });

    // A server tool never reaches the phone.
    agent.send({ type: 'FunctionCallRequest', functions: [{ id: 'f1', name: 'search_places', client_side: true, arguments: JSON.stringify({ category: 'cafe', query: '', radius_m: 800, limit: 5 }) }] });
    expect(await agent.next('FunctionCallResponse')).toMatchObject({ id: 'f1', name: 'search_places', content: expect.stringContaining('Third Wave Coffee') });
    expect(phone.got.some((m) => m.type === 'tool')).toBe(false);

    // A memory tool runs on the phone.
    agent.send({ type: 'FunctionCallRequest', functions: [{ id: 'f2', name: 'check_visited', client_side: true, arguments: '{"place_ids":["n42"]}' }] });
    expect((await phone.next('tool')).call).toEqual({ id: 'f2', name: 'check_visited', input: { places: [{ id: 'n42', name: 'Third Wave Coffee', lat: 12.9356, lng: 77.6249 }] } });
    phone.send({ type: 'tool-result', id: 'made-up', output: 'ignored' });
    phone.send({ type: 'tool-result', id: 'f2', output: '[{"id":"n42","visited":false}]' });
    expect(await agent.next('FunctionCallResponse', 2)).toMatchObject({ id: 'f2', name: 'check_visited', content: '[{"id":"n42","visited":false}]' });

    // The voice model sends "" as two literal quote marks.
    agent.send({ type: 'FunctionCallRequest', functions: [{ id: 'f3', name: 'memory_query', client_side: true, arguments: JSON.stringify({ kind: 'top_places', place: '""', from: '', to: '' }) }] });
    expect((await phone.next('tool', 2)).call.input.place).toBe('');

    // The place is attached once, when it is named.
    agent.send({ type: 'ConversationText', role: 'assistant', content: 'Try Third Wave Coffee.' });
    agent.send({ type: 'ConversationText', role: 'assistant', content: 'Third Wave Coffee is close.' });
    expect((await phone.next('said', 2)).places).toMatchObject([{ id: 'n42' }]);
    expect((await phone.next('said', 3)).places).toEqual([]);

    phone.send({ type: 'end' });
    const ended = (await phone.next('ended')) as Extract<AiCallEvent, { type: 'ended' }>;
    expect(ended.reason).toBeNull();
    await until(() => agent.ws.readyState === WebSocket.CLOSED || undefined, 'the agent to hang up');

    // The chat carries on from the call, and still knows the place.
    const r = await h.app.inject({ method: 'POST', url: '/ai/chat', headers: bearer(u.token), payload: { message: 'How far is it?', cell, localTime, state: ended.state } });
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(chatRequests[0]!.messages)).toContain('Try Third Wave Coffee. Third Wave Coffee is close.');
    const turn = r.json() as AiTurn;
    expect(turn.places).toMatchObject([{ id: 'n42' }]);

    // And the next call hears the chat, without the hidden context lines.
    const again = await connect(u.token, { state: turn.state });
    const past = again.agent.got[0]!.agent.context.messages as { role: string; content: string }[];
    expect(past.at(-1)).toEqual({ type: 'History', role: 'assistant', content: 'About 300 metres.' });
    expect(past.at(-2)!.content).toBe('How far is it?');
    again.phone.send({ type: 'end' });
    await again.phone.next('ended');
  });

  it('says something when a lookup is slow', async () => {
    const u = await newUser(h.app, 'divya');
    const { agent } = await connect(u.token);
    agent.send({ type: 'ConversationText', role: 'user', content: 'Any park near me?' });
    slowMap = 1700;
    agent.send({ type: 'FunctionCallRequest', functions: [{ id: 'f1', name: 'search_places', client_side: true, arguments: JSON.stringify({ category: '', query: 'slow park', radius_m: 900, limit: 5 }) }] });
    await agent.next('FunctionCallResponse').finally(() => (slowMap = 0));
    expect(agent.got.map((m) => m.type)).toEqual(['Settings', 'InjectAgentMessage', 'FunctionCallResponse']);
  });

  it('starts fresh from a tampered chat, and ends when the agent fails', async () => {
    const u = await newUser(h.app, 'ravi');
    const { phone, agent } = await connect(u.token, { state: 'not.real' });
    expect(agent.got[0]!.agent.context).toBeUndefined();
    agent.send({ type: 'Error', code: 'FAILED_TO_THINK', description: 'secret detail' });
    const ended = await phone.next('ended');
    expect(ended.reason).toBe('The call dropped. Try again.');
  });

  it('keeps one call per account and hangs up when the phone disappears', async () => {
    const u = await newUser(h.app, 'meera');
    const first = await connect(u.token);
    const second = await connect(u.token);
    expect((await first.phone.next('ended')).reason).toBe('You started another call.');
    second.phone.ws.terminate();
    await until(() => second.agent.ws.readyState === WebSocket.CLOSED || undefined, 'the agent to hang up');
  });

  it('stops at the daily limit and allows calls again the next day', async () => {
    const u = await newUser(h.app, 'kiran');
    const { phone } = await connect(u.token);
    const now = Date.now;
    Date.now = () => now() + 31 * 60_000;
    try {
      phone.send({ type: 'end' });
      await phone.next('ended');
    } finally {
      Date.now = now;
    }
    expect((await dial(u.token).next('ended')).reason).toContain('30 minutes');
    clock.set('2026-10-15T06:00:00Z');
    await connect(u.token);
  });
});
