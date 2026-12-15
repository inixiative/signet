import { z } from 'zod';
import type { DataStreamFamily } from '../src';

export type TestStreamKey = { signetId: string; itemId: string };
export type TestStreamEntry = { journalSeq: number; text: string };
export type TestStreamView = { journalSeq: number; entries: TestStreamEntry[] };

const entrySchema = z.object({ journalSeq: z.number().int(), text: z.string() });

export const testStreamName = ({ signetId, itemId }: TestStreamKey) =>
  `testStream:itemId:${itemId}:signetId:${signetId}`;

export const testStreamFamily: DataStreamFamily<TestStreamKey, TestStreamView, TestStreamEntry> = {
  name: testStreamName,
  owns: (stream) => stream.startsWith('testStream:'),
  snapshot: (payload) => {
    const data = z
      .object({ data: z.object({ journalSeq: z.number().int(), entries: z.array(z.unknown()) }) })
      .safeParse(payload);
    if (!data.success) return null;
    const entries: TestStreamEntry[] = [];
    let dropped = 0;
    for (const raw of data.data.data.entries) {
      const parsed = entrySchema.safeParse(raw);
      if (parsed.success) entries.push(parsed.data);
      else dropped++;
    }
    return {
      snapshot: { journalSeq: data.data.data.journalSeq, entries },
      ...(dropped ? { problem: `dropped ${dropped} entries` } : {}),
    };
  },
  append: (type, payload) => {
    const parsed = entrySchema.safeParse(payload);
    return type === 'append' && parsed.success ? parsed.data : null;
  },
  gap: 'resync',
};
