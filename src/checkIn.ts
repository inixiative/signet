import { z } from 'zod';

/** What a hosted service last did, and when. */
export const checkInSchema = z.object({ at: z.iso.datetime(), doing: z.string().min(1).max(120) });
export type CheckIn = z.infer<typeof checkInSchema>;

/** Returns the function a service calls each time its work moves, never from a timer: a stuck service must fall silent. */
export const makeCheckIn = (report: (checkIn: CheckIn) => void) => {
  let last = { at: 0, doing: '' };
  return (doing: string) => {
    const at = Date.now();
    // why: a stream moves many times a second
    if (doing === last.doing && at - last.at < 1000) return;
    last = { at, doing };
    report({ at: new Date(at).toISOString(), doing });
  };
};
