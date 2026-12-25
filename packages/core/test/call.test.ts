import { expect, it } from 'vitest';
import { SpeechQueue } from '../src/ai';

const chunk = (ms: number) => new Uint8Array(ms * 32); // 16 kHz, 16-bit

it('feeds the speaker a little ahead and drops the rest when interrupted', () => {
  const q = new SpeechQueue();
  for (let i = 0; i < 100; i++) q.push(chunk(30)); // 3 seconds of speech
  expect(q.take(0)).toHaveLength(9); // just past 250 ms
  expect(q.take(0)).toHaveLength(0);
  expect(q.take(100)).toHaveLength(3); // 90 ms used up, topped up again
  q.clear();
  expect(q.take(200)).toHaveLength(0);
  expect(q.speaking(200)).toBe(true); // what the speaker already has
  expect(q.speaking(400)).toBe(false);
  q.push(chunk(30)); // the next reply starts from now, not from the old one
  expect(q.take(5000)).toHaveLength(1);
  expect(q.speaking(5020)).toBe(true);
  expect(q.speaking(5031)).toBe(false);
});
