import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { type CheckIn, checkInSchema, makeCheckIn } from '../src/contracts';

const start = Date.parse('2026-12-27T12:00:00.000Z');
afterEach(() => void setSystemTime());

test('reports when the work moved and what it was doing', () => {
  setSystemTime(start);
  const reports: CheckIn[] = [];
  makeCheckIn((report) => reports.push(report))('a model call');
  expect(reports).toEqual([{ at: '2026-12-27T12:00:00.000Z', doing: 'a model call' }]);
  expect(checkInSchema.parse(reports[0])).toEqual(reports[0]!);
});

test('what it was doing is a short label', () => {
  const at = '2026-12-27T12:00:00.000Z';
  expect(checkInSchema.safeParse({ at, doing: 'a'.repeat(120) }).success).toBe(true);
  expect(checkInSchema.safeParse({ at, doing: 'a'.repeat(121) }).success).toBe(false);
});

test('a stream reports once a second, and new work at once', () => {
  const reports: CheckIn[] = [];
  const checkIn = makeCheckIn((report) => reports.push(report));
  for (const [ms, doing] of [
    [0, 'a model call'],
    [999, 'a model call'],
    [999, 'a build'],
    [1000, 'a model call'],
    [2000, 'a model call'],
  ] as const) {
    setSystemTime(start + ms);
    checkIn(doing);
  }
  expect(reports.map(({ at, doing }) => [Date.parse(at) - start, doing])).toEqual([
    [0, 'a model call'],
    [999, 'a build'],
    [1000, 'a model call'],
    [2000, 'a model call'],
  ]);
});
