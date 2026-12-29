import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext } from 'playwright-core';
import { between, collect, HUMAN_PACE, type CollectOp, type Pace } from '../adapters/x-data/collect.ts';
import { inActiveHours, readCapReached, remainingQuota, type RiskSignal } from '../adapters/x-data/accounts/policy.ts';
import { assertEgressIp, isLoggedIn, openAccountContext } from '../adapters/x-data/browser/session.ts';
import { profileDir, type AccountConfig } from './config.ts';
import type { Store } from './store.ts';
import type { TaskSource } from './tasks.ts';

const MIN = 60_000;
export const log = (msg: string) => console.log(`${new Date().toLocaleString('sv-SE')} ${msg}`);

export interface RunnerDeps {
  store: Store; tasks: TaskSource; handles: string[]; signal: AbortSignal; headless: boolean;
  pace?: Pace; gapMs?: [number, number];
  open?: (a: AccountConfig) => Promise<BrowserContext>; // 测试注入
}

/** 执行一次采集并记录；出现风控信号立即改账号状态 */
export async function execute(store: Store, ctx: BrowserContext, t: { op: CollectOp; target: string; storeAs?: string; limit: number },
  who: { accountId: number | null }, pace: Pace = HUMAN_PACE) {
  const page = ctx.pages()[0] ?? await ctx.newPage();
  const loggedIn = who.accountId !== null;
  let fresh = 0; let failed = 0; let note = '';
  const r = await collect(page, t.op, t.target, { limit: t.limit, loggedIn, pace, debugDir: join(store.dataDir, 'debug'), onRecord: async (rec) => {
    fresh += await store.record({ channel: loggedIn ? 'browser' : 'guest', accountId: who.accountId, op: t.op, target: t.storeAs ?? t.target }, rec);
    if (rec.status !== 'ok') { failed++; note = rec.note ?? rec.status; }
  } });
  if (r.risk && who.accountId !== null) await store.markRisk(who.accountId, r.risk);
  return { ...r, fresh, ok: !failed && !r.risk, note };
}

/** 现在能不能采；不能时给出原因 */
export async function blockedReason(store: Store, cfg: AccountConfig, handles: string[], now = new Date()): Promise<{ stop: boolean; reason: string } | { quota: number }> {
  const row = await store.refreshStatus(cfg, now);
  if (row.status === 'retired') return { stop: true, reason: '账号已被封，退役' };
  if (row.status === 'verify_pending') return { stop: true, reason: `需要人工处理（${row.lastRiskSignal}），处理后执行 resume` };
  if (row.status === 'cooling') return { stop: false, reason: `冷却到 ${row.coolingUntil?.toLocaleString('sv-SE')}` };
  if (readCapReached(await store.total24h(now))) return { stop: false, reason: '达到全系统 24 小时读取上限' };
  const guard = await store.guard(handles, now);
  if (guard === 'paused') return { stop: false, reason: '超过 40% 账号触发风控，全部暂停' };
  if (!inActiveHours(now, cfg.timezone, cfg.activeHours)) return { stop: false, reason: '不在活跃时段' };
  const used = await store.usage(row.id, now);
  const quota = remainingQuota({ dailyQuota: cfg.dailyQuota, registeredAt: new Date(cfg.registeredAt), usedHour: used.hour, usedDay: used.day, throttled: guard === 'throttled' }, now);
  return quota > 0 ? { quota } : { stop: false, reason: '小时或日配额已用完' };
}

/** 一次会话：20–40 分钟，或配额、任务用完、出现风控信号时提前结束 */
export async function runSession(cfg: AccountConfig, d: RunnerDeps): Promise<void> {
  const row = await d.store.account(cfg.handle);
  const ctx = await (d.open ?? (async (a) => {
    const c = await openAccountContext(a, profileDir(a.handle), { headless: d.headless, readOnly: true });
    try { await assertEgressIp(c, a.egressIp); } catch (e) { await c.close(); throw e; }
    return c;
  }))(cfg);
  try {
    if (!await isLoggedIn(ctx)) throw new Error('还没有登录，请先执行 login');
    const end = Date.now() + between(20, 40) * MIN;
    let suspicious = 0;
    log(`[${cfg.handle}] 会话开始`);
    while (Date.now() < end && !d.signal.aborted) {
      const state = await blockedReason(d.store, cfg, d.handles);
      if ('reason' in state) { log(`[${cfg.handle}] 会话结束：${state.reason}`); return; }
      const t = await d.tasks.next((op) => d.store.operationPaused(op));
      if (!t) { log(`[${cfg.handle}] 暂时没有任务`); return; }
      let ok = false;
      try {
        const r = await execute(d.store, ctx, { ...t, storeAs: t.query, limit: Math.min(t.limit, state.quota) }, { accountId: row.id }, d.pace);
        ok = r.ok;
        log(`[${cfg.handle}] ${t.op} ${t.target} → ${r.items} 条，新 ${r.fresh}${r.risk ? `，风控：${r.risk}` : ok ? '' : `，失败：${r.note}`}`);
        if (r.risk) return;
        // 本该有内容却连续为空，视为被静默限制
        const tweets = r.profile?.users[0]?.public_metrics.tweet_count ?? 0;
        const expectItems = t.op === 'timeline' ? tweets > 20 && !r.profile?.users[0]?.protected : t.firstRun;
        if (ok && r.items > 0) suspicious = 0;
        else if (ok && expectItems && ++suspicious >= 3) {
          const s: RiskSignal = 'abnormal_result';
          await d.store.markRisk(row.id, s);
          log(`[${cfg.handle}] 连续 3 次结果异常为空，进入冷却`);
          return;
        }
      } finally { await d.tasks.done(t, ok); }
      await nap(between(...(d.gapMs ?? [20_000, 90_000])), d.signal);
    }
  } finally { await ctx.close(); }
}

/** 单个账号的常驻循环 */
export async function runAccount(cfg: AccountConfig, d: RunnerDeps): Promise<void> {
  let last = '';
  let failures = 0;
  while (!d.signal.aborted) {
    const state = await blockedReason(d.store, cfg, d.handles);
    if ('reason' in state) {
      if (state.reason !== last) log(`[${cfg.handle}] 等待：${state.reason}`);
      last = state.reason;
      if (state.stop) return;
      await nap(5 * MIN, d.signal);
      continue;
    }
    last = '';
    try { await runSession(cfg, d); failures = 0; } catch (e) {
      log(`[${cfg.handle}] 会话出错：${(e as Error).message.split('\n')[0]}`);
      if (++failures >= 3) { log(`[${cfg.handle}] 连续出错 3 次，停止该账号`); return; }
    }
    await nap(between(30, 90) * MIN, d.signal);
  }
}

export async function nap(ms: number, signal: AbortSignal): Promise<void> {
  try { await sleep(ms, undefined, { signal }); } catch { /* 收到停止信号 */ }
}
