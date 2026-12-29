import { Value } from 'typebox/value';
import { XPost, XUser } from './provider.ts';

type Json = Record<string, any>;
export interface Parsed { posts: XPost[]; users: XUser[]; invalid: number; unavailable: boolean; errorCodes: number[] }

/**
 * 从页面自身的 GraphQL 响应里提取帖子和用户。
 * 按 __typename 遍历而不依赖外层路径，X 调整时间线包装结构时不受影响；广告条目跳过。
 */
export function parseResponse(body: unknown): Parsed {
  const posts = new Map<string, XPost>();
  const users = new Map<string, XUser>();
  const bad = new Set<string>();
  let unavailable = false;

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { for (const n of node) visit(n); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Json;
    const entryId = o.entryId ?? o.entry_id;
    if (typeof entryId === 'string' && entryId.startsWith('promoted')) return;
    if (o.promotedMetadata || o.promoted_metadata) return;
    if (o.__typename === 'UserUnavailable') unavailable = true;
    // 只含 ID 的引用（被引用帖的占位、被提及的用户）不是完整对象，跳过
    if (o.__typename === 'Tweet' && o.rest_id && (o.details || o.legacy?.full_text !== undefined || o.legacy?.created_at)) {
      const p = toPost(o);
      if (Value.Check(XPost, p)) posts.set(p.id, p); else bad.add(`t${o.rest_id}`);
    } else if (o.__typename === 'User' && (o.relationship_counts || o.legacy?.followers_count !== undefined)) {
      const u = toUser(o);
      if (Value.Check(XUser, u)) users.set(u.id, u); else bad.add(`u${o.rest_id}`);
    }
    for (const k in o) visit(o[k]);
  };
  const root = (body ?? {}) as Json;
  visit(root.data);
  const errorCodes = Array.isArray(root.errors)
    ? root.errors.map((e: Json) => Number(e?.code ?? e?.extensions?.code)).filter(Number.isFinite) : [];
  return { posts: [...posts.values()], users: [...users.values()], invalid: bad.size, unavailable, errorCodes };
}

/** 新版网页把首屏数据写在 HTML 里：取出指定请求名的结果，形状与接口响应相同 */
export function embeddedResponses(html: string): Array<{ name: string; body: unknown }> {
  const names = new Map<number, string>();
  const out: Array<{ name: string; body: unknown }> = [];
  for (const m of html.matchAll(/<script[^>]*\sdata-graphql-request-stream[^>]*>([\s\S]*?)<\/script>/g)) {
    let chunks: unknown;
    try { chunks = JSON.parse(m[1]!); } catch { continue; }
    if (!Array.isArray(chunks)) continue;
    for (const c of chunks as Json[]) {
      if (c.kind === 0) names.set(c.requestId, String(c.name));
      else if (c.result && names.has(c.requestId)) out.push({ name: names.get(c.requestId)!, body: c.result.value ?? c.result });
    }
  }
  return out;
}

// 以下两个函数同时兼容新版（details / counts / relationship_counts）和旧版（legacy）字段
function toPost(t: Json): unknown {
  const l = t.legacy ?? {};
  const d = t.details ?? {};
  const c = t.counts ?? l;
  const views = Number(t.views?.count);
  return clean({
    id: t.rest_id,
    author_id: l.user_id_str ?? t.core?.user_results?.result?.rest_id,
    conversation_id: l.conversation_id_str,
    text: t.note_tweet?.note_tweet_results?.result?.text ?? d.full_text ?? l.full_text,
    lang: l.lang,
    created_at: iso(d.created_at_ms ?? l.created_at),
    public_metrics: clean({
      like_count: c.favorite_count, reply_count: c.reply_count, retweet_count: c.retweet_count,
      quote_count: c.quote_count, impression_count: Number.isFinite(views) ? views : undefined,
    }),
  });
}

function toUser(u: Json): unknown {
  const l = u.legacy ?? {};
  return clean({
    id: u.rest_id,
    username: u.core?.screen_name ?? l.screen_name,
    name: u.core?.name ?? l.name,
    description: l.description ?? u.profile_bio?.description,
    location: typeof l.location === 'string' ? l.location : u.location?.location,
    created_at: iso(u.core?.created_at_ms ?? u.core?.created_at ?? l.created_at),
    protected: Boolean(u.privacy?.protected ?? l.protected ?? false),
    public_metrics: {
      followers_count: u.relationship_counts?.followers ?? l.followers_count,
      following_count: u.relationship_counts?.following ?? l.friends_count,
      tweet_count: u.tweet_counts?.tweets ?? l.statuses_count,
    },
  });
}

function iso(s: unknown): string | undefined {
  const d = typeof s === 'string' || typeof s === 'number' ? new Date(s) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}
function clean<T extends Json>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
}
