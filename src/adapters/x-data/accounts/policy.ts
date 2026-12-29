import type { AccountStatus } from '../../../db/schema.ts';

// 账号配额、冷却、停采判定。全部是纯函数，不依赖数据库和网络。

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export type RiskSignal = 'rate_limited' | 'access_denied' | 'login_required' | 'verification_required' | 'suspended' | 'abnormal_result';

/** 放量：前 2 周 10%，第 3 周 50%，第 4 周起 100% */
export function rampRatio(registeredAt: Date, now: Date): number {
  const days = (now.getTime() - registeredAt.getTime()) / DAY;
  return days < 14 ? 0.1 : days < 21 ? 0.5 : 1;
}

/** 当前还能读多少条；小时配额为日配额的 1/6 */
export function remainingQuota(q: { dailyQuota: number; registeredAt: Date; usedHour: number; usedDay: number; throttled: boolean }, now: Date): number {
  const daily = Math.floor(q.dailyQuota * rampRatio(q.registeredAt, now) * (q.throttled ? 0.5 : 1));
  return Math.max(0, Math.min(daily - q.usedDay, Math.ceil(daily / 6) - q.usedHour));
}

export function localHour(now: Date, timezone: string): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(now));
}
export function inActiveHours(now: Date, timezone: string, [start, end]: readonly [number, number]): boolean {
  const h = localHour(now, timezone);
  return start <= end ? h >= start && h < end : h >= start || h < end;
}

/** 从 HTTP 状态、跳转地址、错误码识别风控信号 */
export function detectRisk(x: { httpStatus?: number; pageUrl?: string; errorCodes?: number[]; loggedIn: boolean }): RiskSignal | null {
  const codes = x.errorCodes ?? [];
  if (codes.includes(64)) return 'suspended';
  if (codes.includes(326)) return 'verification_required';
  if (x.pageUrl) {
    const path = new URL(x.pageUrl).pathname;
    if (path.startsWith('/account/access')) return 'verification_required';
    if (x.loggedIn && (path.startsWith('/i/flow/') || path === '/login' || path.startsWith('/logout'))) return 'login_required';
  }
  if (x.httpStatus === 429 || codes.includes(88)) return 'rate_limited';
  if (x.httpStatus === 401 || codes.includes(32)) return 'login_required';
  if (x.httpStatus === 403) return 'access_denied';
  return null;
}

/** 出现信号后的账号状态：封禁退役；要验证或重新登录等人工；其余冷却，近 7 天每多一次加 24 小时，最长 72 小时 */
export function afterRisk(signal: RiskSignal, priorRisks7d: number, now: Date): { status: AccountStatus; coolingUntil: Date | null } {
  if (signal === 'suspended') return { status: 'retired', coolingUntil: null };
  if (signal === 'verification_required' || signal === 'login_required') return { status: 'verify_pending', coolingUntil: null };
  return { status: 'cooling', coolingUntil: new Date(now.getTime() + Math.min(3, 1 + priorRisks7d) * DAY) };
}

export function workingStatus(registeredAt: Date, now: Date): AccountStatus {
  return rampRatio(registeredAt, now) < 1 ? 'warming' : 'active';
}

/** 24 小时内出现风控信号的账号占比：> 20% 降速，> 40% 暂停登录通道 */
export function globalGuard(riskyAccounts: number, totalAccounts: number): 'normal' | 'throttled' | 'paused' {
  const r = totalAccounts ? riskyAccounts / totalAccounts : 0;
  return r > 0.4 ? 'paused' : r > 0.2 ? 'throttled' : 'normal';
}

export const READ_CAP_24H = 500_000;
export function readCapReached(total24h: number, cap = READ_CAP_24H): boolean { return total24h >= Math.min(cap, READ_CAP_24H); }

/** 某操作最近的请求里解析失败超过 20% 就暂停；至少 5 次请求才判定 */
export function shouldPauseOperation(recent: Array<{ status: string }>): boolean {
  const judged = recent.filter((r) => r.status === 'ok' || r.status === 'parse_error');
  return judged.length >= 5 && judged.filter((r) => r.status === 'parse_error').length / judged.length > 0.2;
}
