export const PRESENCE_INTERVAL_MS = 15_000;
const PRESENCE_TIMEOUT_MS = 45_000;

export interface InterviewTiming {
  startedAt: string;
  status?: string;
  endedAt?: string | null;
  pausedAt?: string | null;
  pausedMs?: number;
  lastActiveAt?: string | null;
}

/** 崩溃或断网没有发来暂停请求时，以最后一次在线为暂停时间。 */
export function idlePauseAt(session: InterviewTiming, now = Date.now()): string | null {
  if (session.status !== "active" || !session.lastActiveAt) return null;
  return now - Date.parse(session.lastActiveAt) >= PRESENCE_TIMEOUT_MS ? session.lastActiveAt : null;
}

export function elapsedMs(session: InterviewTiming, now = Date.now()): number {
  const stop = session.endedAt ?? session.pausedAt ?? idlePauseAt(session, now);
  const elapsed = (stop ? Date.parse(stop) : now) - Date.parse(session.startedAt) - (session.pausedMs ?? 0);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}

export function timerLabel(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? [hours, minutes, seconds % 60] : [minutes, seconds % 60])
    .map((part) => String(part).padStart(2, "0")).join(":");
}
