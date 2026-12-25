import * as Speech from 'expo-speech';
import {
  addExpoTwoWayAudioEventListener as onAudio,
  initialize,
  playPCMData,
  requestMicrophonePermissionsAsync,
  tearDown,
  toggleRecording,
} from '@speechmatics/expo-two-way-audio';
import { SpeechQueue, type AiCallEvent, type AiCallMessage, type AiPlace, type AiRoute } from '@unfog/core';
import { currentCell, getAiSettings, localTimeIso } from './ai';
import { runPhoneTool } from './ai-memory';
import { errorMessage } from './api';
import { API_URL } from './config';
import { getToken } from './secure';

/** One turn of the call. Sentences of the same turn are joined. */
export type CallLine = { role: 'user' | 'assistant'; text: string; places: AiPlace[]; routes: AiRoute[]; shared: string[] };
export type CallEnd = { reason: string | null; state: string | null };

type Handlers = {
  onLive: () => void;
  onLines: (lines: CallLine[]) => void;
  /** Who is making sound now, and how loud (0 to 1). */
  onLevel: (who: 'me' | 'haunts', level: number) => void;
  onEnd: (end: CallEnd) => void;
};

export type Call = { mute: (on: boolean) => void; hangUp: () => void };

const DECLINED = 'The user chose not to share their private memory. Carry on without it.';
const CONNECT_MS = 20_000;

let active = false;
/** The voice walking guide stays quiet during a call. */
export const isOnCall = () => active;

/** Starts a live call. Everything it opens is closed exactly once, whoever hangs up. */
export function startCall(state: string | undefined, h: Handlers): Call {
  const queue = new SpeechQueue();
  const lines: CallLine[] = [];
  let shared: string[] = [];
  let ws: WebSocket | null = null;
  let live = false;
  let muted = false;
  let over = false;
  const cleanup: (() => void)[] = [];
  active = true;

  const finish = (end: CallEnd) => {
    if (over) return;
    over = true;
    active = false;
    cleanup.forEach((fn) => fn());
    ws?.close();
    h.onEnd(end);
  };
  const send = (m: AiCallMessage) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };

  const onEvent = async (e: AiCallEvent) => {
    switch (e.type) {
      case 'ready':
        live = true;
        return h.onLive();
      case 'interrupt':
        return queue.clear();
      case 'said': {
        let line = lines.at(-1);
        if (line?.role !== e.role) lines.push((line = { role: e.role, text: '', places: [], routes: [], shared: [] }));
        line.text = `${line.text} ${e.text}`.trim();
        line.places.push(...e.places);
        line.routes.push(...e.routes);
        if (e.role === 'assistant') {
          line.shared.push(...shared);
          shared = [];
        }
        return h.onLines(lines.map((l) => ({ ...l })));
      }
      case 'tool': {
        let output = DECLINED;
        try {
          if ((await getAiSettings()).memoryConsent) {
            const r = await runPhoneTool(e.call);
            output = r.output;
            shared.push(r.shared);
          }
        } catch (err) {
          output = errorMessage(err);
        }
        return send({ type: 'tool-result', id: e.call.id, output: output.slice(0, 12_000) });
      }
      case 'ended':
        return finish({ reason: e.reason, state: e.state });
    }
  };

  const open = async () => {
    void Speech.stop();
    if (!(await requestMicrophonePermissionsAsync()).granted) {
      return finish({ reason: 'Haunts needs the microphone for a call. Turn it on in your phone’s settings.', state: null });
    }
    const [token, cell] = await Promise.all([getToken(), currentCell()]);
    if (over) return;
    if (!(await initialize())) return finish({ reason: 'The microphone is busy. Close other calls and try again.', state: null });
    // tearDown also gives the speaker back to music and other apps.
    if (over) return void tearDown();
    cleanup.push(() => void tearDown());

    const subs = [
      onAudio('onMicrophoneData', ({ data }) => {
        // Muted sends silence, so the call stays open.
        if (live && ws?.readyState === WebSocket.OPEN) ws.send(muted ? new Uint8Array(data.byteLength) : data);
      }),
      onAudio('onInputVolumeLevelData', ({ data }) => {
        if (!queue.speaking(Date.now())) h.onLevel('me', muted ? 0 : data);
      }),
      onAudio('onOutputVolumeLevelData', ({ data }) => {
        if (queue.speaking(Date.now())) h.onLevel('haunts', data);
      }),
      // A phone call or Siri took the microphone.
      onAudio('onAudioInterruption', ({ data }) => {
        if (data !== 'ended') hangUp();
      }),
    ];
    const pump = setInterval(() => queue.take(Date.now()).forEach((chunk) => playPCMData(chunk)), 40);
    const late = setTimeout(() => {
      if (!live) finish({ reason: 'The call could not connect. Check your internet and try again.', state: null });
    }, CONNECT_MS);
    cleanup.push(() => {
      subs.forEach((s) => s.remove());
      clearInterval(pump);
      clearTimeout(late);
    });

    // React Native's WebSocket takes headers as a third argument, which the web types do not know.
    const Socket = WebSocket as unknown as new (url: string, protocols: string[], options: { headers: Record<string, string> }) => WebSocket;
    ws = new Socket(`${API_URL.replace(/^http/, 'ws')}/ai/call`, [], { headers: { Authorization: `Bearer ${token}` } });
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      send({ type: 'start', cell, localTime: localTimeIso(), state });
      toggleRecording(true);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (over) return;
      if (typeof e.data === 'string') void onEvent(JSON.parse(e.data) as AiCallEvent);
      else queue.push(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = () => finish({ reason: live ? 'The call dropped. Try again.' : 'The call could not connect. Try again.', state: null });
  };

  const hangUp = () => {
    if (over) return;
    if (!live) return finish({ reason: null, state: null });
    // The server answers with the conversation, so the chat can carry on from it.
    send({ type: 'end' });
    queue.clear();
    toggleRecording(false);
    const t = setTimeout(() => finish({ reason: null, state: null }), 2000);
    cleanup.push(() => clearTimeout(t));
  };

  open().catch((err: unknown) => finish({ reason: errorMessage(err), state: null }));
  return { mute: (on) => void (muted = on), hangUp };
}
