import { elapsedMs, type InterviewTiming } from "../../../shared/timer.ts";

export interface TimedSession extends InterviewTiming {
  durationMinutes: number;
  status: string;
}

export { elapsedMs };

/** 是否不限时（durationMinutes 为 0 表示不限时） */
export function unlimited(session: TimedSession): boolean {
  return !(session.durationMinutes > 0);
}

/** 剩余时长（毫秒）。暂停期间同样恒定，所以前端显示的倒计时会冻住；不限时返回 Infinity。 */
export function remainingMs(session: TimedSession, now = Date.now()): number {
  if (unlimited(session)) return Number.POSITIVE_INFINITY;
  return Math.max(0, session.durationMinutes * 60_000 - elapsedMs(session, now));
}

/**
 * 是否已超时。暂停中的会话永不过期——它没在消耗面试时长，
 * 而且服务端巡检本来就只扫 status='active'，这里再兜一层。
 */
export function expired(session: TimedSession, now = Date.now()): boolean {
  if (session.status === "paused") return false;
  return remainingMs(session, now) === 0;
}
