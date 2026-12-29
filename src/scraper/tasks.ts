import type { Store } from './store.ts';
import type { CollectOp } from '../adapters/x-data/collect.ts';
import { DAY } from '../adapters/x-data/accounts/policy.ts';

export interface Task { op: CollectOp; target: string; query: string; limit: number; firstRun: boolean }
const RESEARCH_MS = 6 * 3_600_000; // 同一个词至少隔 6 小时再搜

/** 所有账号共用的任务源：同一个词同一时间只给一个账号；搜索后穿插评论区和时间线 */
export class TaskSource {
  private readonly store: Store;
  private readonly keywords: string[];
  private readonly nextAt = new Map<string, number>();
  private readonly claimed = new Set<string>();
  private readonly followUps: Task[] = [];
  constructor(store: Store, keywords: string[]) { this.store = store; this.keywords = keywords; }

  async next(isPaused: (op: CollectOp) => Promise<boolean>, now = Date.now()): Promise<Task | null> {
    for (let i = 0; i < this.followUps.length; i++) {
      if (await isPaused(this.followUps[i]!.op)) continue;
      const [t] = this.followUps.splice(i, 1);
      if (t) return t;
    }
    if (await isPaused('search')) return null;
    const query = this.keywords.filter((k) => !this.claimed.has(k) && (this.nextAt.get(k) ?? 0) <= now)
      .sort((a, b) => (this.nextAt.get(a) ?? 0) - (this.nextAt.get(b) ?? 0))[0];
    if (query === undefined) return null;
    this.claimed.add(query);
    const since = await this.store.sinceId(query);
    const scope = since ? `since_id:${since}` : `since:${new Date(now - 30 * DAY).toISOString().slice(0, 10)}`;
    return { op: 'search', target: `${query} ${scope}`, query, limit: 60, firstRun: !since };
  }

  async done(t: Task, ok: boolean, now = Date.now()): Promise<void> {
    if (t.op !== 'search') { if (ok && t.op === 'timeline') await this.store.timelineFetched(t.target); return; }
    this.claimed.delete(t.query);
    this.nextAt.set(t.query, now + (ok ? RESEARCH_MS : RESEARCH_MS / 12)); // 失败 30 分钟后换账号再试
    if (!ok) return;
    const posts = await this.store.hotPosts(t.query, 2);
    const authors = await this.store.staleAuthors(t.query, 3);
    const mk = (op: CollectOp, target: string, limit: number): Task => ({ op, target, query: t.query, limit, firstRun: false });
    for (let i = 0; i < 3; i++) {
      if (authors[i]) this.followUps.push(mk('timeline', authors[i]!, 20));
      if (posts[i]) this.followUps.push(mk('replies', posts[i]!, 40));
    }
  }
}
