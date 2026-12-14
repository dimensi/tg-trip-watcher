import type { SearchProfile } from '../domain/profile';
import type { Evaluation, NotificationSchedule } from './travelPorts';

const minute = 60_000;
const day = 1_440 * minute;
type Policy = SearchProfile['notifications'];

function wallClock(timeZone: string): (time: number) => number {
  const format = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return (time) => {
    const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  };
}

function clockMinute(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function digestTime(now: number, timeZone: string, localTime: string): number {
  const local = wallClock(timeZone);
  const currentDay = Math.floor(local(now) / day) * day;
  for (let date = currentDay; date <= currentDay + 3 * day; date += day) {
    const offsets = [...new Set([-2, -1, 0, 1, 2].map((days) => {
      const sample = date + days * day;
      return local(sample) - sample;
    }))];
    for (let wall = date + clockMinute(localTime) * minute; wall < date + day; wall += minute) {
      const valid = offsets.map((offset) => wall - offset).filter((utc) => local(utc) === wall);
      if (!valid.length) continue;
      // Gaps move forward. Folds use only the first occurrence for the local day.
      const first = Math.min(...valid);
      if (first >= now) return first;
      break;
    }
  }
  throw new Error('No digest window found');
}

function quietPredicate(policy: Policy): ((time: number) => boolean) | undefined {
  if (!policy.quietHours || policy.mode.kind === 'off') return;
  const { start, end } = policy.quietHours;
  const from = clockMinute(start);
  const to = clockMinute(end);
  const local = wallClock(policy.timeZone);
  return (time) => {
    const clock = ((local(time) % day + day) % day) / minute;
    return from < to ? from <= clock && clock < to : clock >= from || clock < to;
  };
}

/** The claim transaction rechecks this against actual wall time and all coalesced active policies. */
export function deferQuiet(now: number, policies: readonly Policy[]): number | undefined {
  const quiet = policies.map(quietPredicate).filter((predicate) => predicate !== undefined);
  if (!quiet.some((check) => check(now))) return;
  const firstMinute = Math.floor(now / minute) * minute + minute;
  for (let time = firstMinute; time < now + day; time += minute) {
    if (!quiet.some((check) => check(time))) return time;
  }
  // Disjoint allowed periods can cover the entire day. Revisit instead of sending.
  return now + day;
}

export function scheduleNotification(policy: Policy, drop: Evaluation['drop'], now: number): NotificationSchedule | undefined {
  if (policy.mode.kind === 'off') return;
  const minimum = policy.priceDrops?.minimumPercent;
  const urgent = minimum !== undefined && drop.status === 'detected';
  if (urgent || policy.mode.kind === 'instant') {
    return { priority: urgent ? 'urgent' : 'instant', availableAt: deferQuiet(now, [policy]) ?? now };
  }
  if (policy.mode.kind !== 'digest') return;
  const digestWindow = digestTime(now, policy.timeZone, policy.mode.localTime);
  return { priority: 'digest', digestWindow, availableAt: deferQuiet(digestWindow, [policy]) ?? digestWindow };
}

/** All active contributing policies are consulted again at claim, including digest-only profiles. */
export function coalesceSchedules(schedules: readonly NotificationSchedule[]): NotificationSchedule | undefined {
  const rank = { urgent: 0, instant: 1, digest: 2 };
  return [...schedules].sort((a, b) => rank[a.priority] - rank[b.priority] || a.availableAt - b.availableAt
    || (a.digestWindow ?? 0) - (b.digestWindow ?? 0))[0];
}
