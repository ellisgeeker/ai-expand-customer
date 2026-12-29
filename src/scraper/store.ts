import { mkdirSync, readdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { and, count, desc, eq, gte, inArray, isNotNull, lt, sql, sum } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { scraperAccounts, scraperRequests, xPosts, xUsers, type Operation } from '../db/schema.ts';
import { afterRisk, DAY, globalGuard, HOUR, shouldPauseOperation, workingStatus, type RiskSignal } from '../adapters/x-data/accounts/policy.ts';
import type { PageRecord } from '../adapters/x-data/collect.ts';
import type { AccountConfig } from './config.ts';

export type AccountRow = typeof scraperAccounts.$inferSelect;
const RAW_DAYS = 7;
const SAMPLE_DAYS = 30;

export class Store {
  readonly db: Db;
  readonly dataDir: string;
  constructor(db: Db, dataDir: string) { this.db = db; this.dataDir = dataDir; }

  async syncAccounts(accounts: AccountConfig[], dirOf: (h: string) => string): Promise<void> {
    for (const a of accounts) {
      const v = { egressIp: a.egressIp, region: a.region, profileDir: dirOf(a.handle), dailyQuotaJson: { total: a.dailyQuota } };
      await this.db.insert(scraperAccounts).values({ handle: a.handle, ...v }).onConflictDoUpdate({ target: scraperAccounts.handle, set: v });
    }
  }
  async account(handle: string): Promise<AccountRow> {
    const [r] = await this.db.select().from(scraperAccounts).where(eq(scraperAccounts.handle, handle));
    if (!r) throw new Error(`账号 ${handle} 不在配置里`);
    return r;
  }
  /** 冷却到期后恢复；首次可用时从 registered 进入放量 */
  async refreshStatus(cfg: AccountConfig, now = new Date()): Promise<AccountRow> {
    const row = await this.account(cfg.handle);
    const work = workingStatus(new Date(cfg.registeredAt), now);
    const cooled = row.status === 'cooling' && row.coolingUntil !== null && row.coolingUntil <= now;
    if (!cooled && !(['registered', 'warming', 'active'].includes(row.status) && row.status !== work)) return row;
    await this.db.update(scraperAccounts).set({ status: work, coolingUntil: null }).where(eq(scraperAccounts.id, row.id));
    return this.account(cfg.handle);
  }
  async markRisk(accountId: number, signal: RiskSignal, now = new Date()): Promise<void> {
    const [r] = await this.db.select({ n: count() }).from(scraperRequests)
      .where(and(eq(scraperRequests.accountId, accountId), isNotNull(scraperRequests.riskSignal), gte(scraperRequests.createdAt, new Date(now.getTime() - 7 * DAY))));
    // 当前这次已写入请求记录，要减掉
    await this.db.update(scraperAccounts).set({ ...afterRisk(signal, Math.max(0, r!.n - 1), now), lastRiskSignal: signal, lastRiskAt: now }).where(eq(scraperAccounts.id, accountId));
  }
  /** 人工处理完验证后恢复 */
  async resumeAccount(cfg: AccountConfig): Promise<void> {
    const row = await this.account(cfg.handle);
    if (row.status === 'retired') throw new Error('账号已退役，不能恢复');
    await this.db.update(scraperAccounts).set({ status: workingStatus(new Date(cfg.registeredAt), new Date()), coolingUntil: null }).where(eq(scraperAccounts.id, row.id));
  }

  async usage(accountId: number, now = new Date()): Promise<{ hour: number; day: number }> {
    const read = async (ms: number) => {
      const [r] = await this.db.select({ n: sum(scraperRequests.itemsReturned) }).from(scraperRequests)
        .where(and(eq(scraperRequests.accountId, accountId), gte(scraperRequests.createdAt, new Date(now.getTime() - ms))));
      return Number(r?.n ?? 0);
    };
    return { hour: await read(HOUR), day: await read(DAY) };
  }
  async total24h(now = new Date()): Promise<number> {
    const [r] = await this.db.select({ n: sum(scraperRequests.itemsReturned) }).from(scraperRequests).where(gte(scraperRequests.createdAt, new Date(now.getTime() - DAY)));
    return Number(r?.n ?? 0);
  }
  async guard(handles: string[], now = new Date()): Promise<'normal' | 'throttled' | 'paused'> {
    if (!handles.length) return 'normal';
    const rows = await this.db.select().from(scraperAccounts).where(inArray(scraperAccounts.handle, handles));
    return globalGuard(rows.filter((r) => r.lastRiskAt && r.lastRiskAt.getTime() > now.getTime() - DAY).length, rows.length);
  }

  private get opsFile() { return join(this.dataDir, 'operations-resumed.json'); }
  private opsResumed(): Record<string, string> { return existsSync(this.opsFile) ? JSON.parse(readFileSync(this.opsFile, 'utf8')) : {}; }
  /** 研发修好解析后恢复：之前的失败不再计入 */
  resumeOperation(op: Operation): void {
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.opsFile, JSON.stringify({ ...this.opsResumed(), [op]: new Date().toISOString() }));
  }
  async operationPaused(op: Operation): Promise<boolean> {
    const since = new Date(this.opsResumed()[op] ?? 0);
    const rows = await this.db.select({ status: scraperRequests.status }).from(scraperRequests)
      .where(and(eq(scraperRequests.operation, op), gte(scraperRequests.createdAt, since))).orderBy(desc(scraperRequests.id)).limit(20);
    return shouldPauseOperation(rows);
  }

  async record(meta: { channel: 'guest' | 'browser'; accountId: number | null; op: Operation; target: string }, r: PageRecord): Promise<number> {
    const { posts, users } = r.parsed;
    let fresh = 0;
    if (posts.length) {
      const ins = await this.db.insert(xPosts).values(posts.map((p) => ({
        id: p.id, authorId: p.author_id, conversationId: p.conversation_id ?? null, text: p.text, lang: p.lang ?? null,
        publicMetrics: p.public_metrics, postedAt: new Date(p.created_at), source: meta.op, query: meta.op === 'search' ? meta.target : null,
      }))).onConflictDoNothing().returning({ id: xPosts.id });
      fresh = ins.length;
    }
    if (users.length) {
      const ex = (c: string) => sql.raw(`excluded.${c}`);
      await this.db.insert(xUsers).values(users.map((u) => ({
        id: u.id, username: u.username, name: u.name ?? null, description: u.description ?? null, location: u.location ?? null,
        protected: u.protected ? 'yes' as const : 'no' as const, publicMetrics: u.public_metrics, registeredAt: u.created_at ? new Date(u.created_at) : null,
      }))).onConflictDoUpdate({ target: xUsers.id, set: {
        username: ex('username'), name: ex('name'), description: ex('description'), location: ex('location'),
        protected: ex('protected'), publicMetrics: ex('public_metrics'), updatedAt: new Date(),
      } });
    }
    await this.db.insert(scraperRequests).values({
      channel: meta.channel, accountId: meta.accountId, operation: meta.op, itemsReturned: posts.length, itemsNew: fresh,
      itemsInvalid: r.parsed.invalid, latencyMs: Math.round(r.latencyMs), status: r.status, riskSignal: r.riskSignal, rawObjectKey: r.raw ? this.saveRaw(meta.op, r.raw) : null,
    });
    return fresh;
  }
  private saveRaw(op: string, raw: string): string {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${day}/${Date.now()}-${op}-${Math.random().toString(36).slice(2, 8)}.json.gz`;
    mkdirSync(join(this.dataDir, 'raw', day), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dataDir, 'raw', key), gzipSync(raw));
    return key;
  }
  /** 原始响应保留 7 天，样本数据保留 30 天 */
  async cleanup(now = new Date()): Promise<void> {
    const dir = join(this.dataDir, 'raw');
    const oldest = new Date(now.getTime() - RAW_DAYS * DAY).toISOString().slice(0, 10);
    if (existsSync(dir)) for (const d of readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < oldest) rmSync(join(dir, d), { recursive: true });
    const debug = join(this.dataDir, 'debug');
    if (existsSync(debug)) for (const f of readdirSync(debug)) if (Number(f.split('-')[0]) < now.getTime() - RAW_DAYS * DAY) rmSync(join(debug, f), { recursive: true });
    const old = new Date(now.getTime() - SAMPLE_DAYS * DAY);
    await this.db.delete(xPosts).where(lt(xPosts.createdAt, old));
    await this.db.delete(xUsers).where(lt(xUsers.updatedAt, old));
  }

  /** 增量采集：某搜索词已采到的最大帖子 ID */
  async sinceId(query: string): Promise<string | null> {
    const [r] = await this.db.select({ id: sql<string | null>`max(${xPosts.id}::bigint)::text` }).from(xPosts).where(eq(xPosts.query, query));
    return r?.id ?? null;
  }
  /** 该词最近采到的帖子里回复最多的几条 */
  async hotPosts(query: string, limit: number): Promise<string[]> {
    const n = sql`(${xPosts.publicMetrics}->>'reply_count')::int`;
    const rows = await this.db.select({ id: xPosts.id }).from(xPosts)
      .where(and(eq(xPosts.query, query), gte(xPosts.createdAt, new Date(Date.now() - DAY)), sql`${n} >= 3`)).orderBy(desc(n)).limit(limit);
    return rows.map((r) => r.id);
  }
  /** 7 天内没拉过时间线的作者 */
  async staleAuthors(query: string, limit: number): Promise<string[]> {
    const rows = await this.db.selectDistinct({ username: xUsers.username }).from(xUsers).innerJoin(xPosts, eq(xPosts.authorId, xUsers.id))
      .where(and(eq(xPosts.query, query), eq(xUsers.protected, 'no'), sql`(${xUsers.timelineFetchedAt} is null or ${xUsers.timelineFetchedAt} < now() - interval '7 days')`)).limit(limit);
    return rows.map((r) => r.username);
  }
  async timelineFetched(username: string): Promise<void> {
    await this.db.update(xUsers).set({ timelineFetchedAt: new Date() }).where(eq(xUsers.username, username));
  }
}
