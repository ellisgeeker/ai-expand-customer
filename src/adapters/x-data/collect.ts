import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext, Page, Response } from 'playwright-core';
import type { Operation, RequestStatus } from '../../db/schema.ts';
import { detectRisk, type RiskSignal } from './accounts/policy.ts';
import { embeddedResponses, parseResponse, type Parsed } from './parse.ts';

export const X_ORIGIN = 'https://x.com';

/** 每种操作对应的页面请求名。X 改名时只改这里 */
const RESPONSE_NAMES: Record<Exclude<Operation, 'following'>, RegExp> = {
  search: /^Search(ByRawQuery|Timeline)$/,
  replies: /^TweetDetail$/,
  timeline: /^User(Tweets|\w*Timeline)$/,
  profile: /^UserByScreenName$/,
  post: /^(TweetResultByRestId|TweetDetail)$/,
};
export type CollectOp = keyof typeof RESPONSE_NAMES;

export function urlFor(op: CollectOp, target: string): string {
  switch (op) {
    case 'search': return `${X_ORIGIN}/search?q=${encodeURIComponent(target)}&src=typed_query&f=live`;
    case 'replies': case 'post': {
      if (!/^\d+$/.test(target)) throw new Error(`帖子 ID 不合法：${target}`);
      return `${X_ORIGIN}/i/status/${target}`;
    }
    case 'timeline': case 'profile': {
      if (!/^\w{1,20}$/.test(target)) throw new Error(`用户名不合法：${target}`);
      return `${X_ORIGIN}/${target}`;
    }
  }
}

export interface PageRecord { status: RequestStatus; parsed: Parsed; riskSignal: RiskSignal | null; latencyMs: number; raw: string | null; note?: string }
export interface Pace { minMs: number; maxMs: number; responseTimeoutMs: number }
export const HUMAN_PACE: Pace = { minMs: 2_500, maxMs: 8_000, responseTimeoutMs: 25_000 };

export const between = (min: number, max: number) => min + Math.random() * (max - min);
const EMPTY: Parsed = { posts: [], users: [], invalid: 0, unavailable: false, errorCodes: [] };

const WRITE_NAME = /^(Create|Delete|Favorite|Unfavorite|Retweet|Unretweet|Follow|Unfollow|Send|Pin|Unpin|Bookmark|Mute|Block|Join|Leave|Edit)/i;
const WRITE_REST = /\/(friendships|blocks|mutes|statuses|favorites|dm|direct_messages)\/(.*\/)?(create|destroy|new|update|retweet)/;
export function isWriteRequest(url: string, method: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = new URL(url).pathname;
  const name = path.match(/\/graphql\/[^/]+\/(\w+)/)?.[1];
  return name ? WRITE_NAME.test(name) || /mutation$/i.test(name) : WRITE_REST.test(path);
}
/** 只读保障：任何发帖、点赞、关注、私信类请求直接拦掉 */
export async function enforceReadOnly(ctx: BrowserContext): Promise<void> {
  await ctx.route((u) => /(^|\.)(x|twitter)\.com$/.test(u.hostname) && (u.pathname.includes('/graphql/') || WRITE_REST.test(u.pathname)),
    (route) => isWriteRequest(route.request().url(), route.request().method()) ? route.abort() : route.fallback());
}

/**
 * 打开真实页面并滚动，只读取页面自己发出的请求的响应。
 * 每收到一个响应回调一次 onRecord（返回后才继续）；出现风控信号立即停止。
 */
export async function collect(page: Page, op: CollectOp, target: string, opts: {
  limit: number; loggedIn: boolean; pace?: Pace; debugDir?: string; onRecord: (r: PageRecord) => Promise<void>;
}): Promise<{ items: number; risk: RiskSignal | null; profile: Parsed | null }> {
  const pace = opts.pace ?? HUMAN_PACE;
  const queue: Array<{ res: Response | { status: number; body: string }; at: number }> = [];
  let sideRisk: RiskSignal | null = null;
  let profile: Parsed | null = null;
  let mark = Date.now();
  const profileReads: Promise<void>[] = [];

  const seen: string[] = []; // 只记状态、域名和路径，不含参数
  let navStatus: number | undefined; // 空内容的错误响应会让 goto 抛异常，状态码只能从这里拿
  const onResponse = (res: Response) => {
    if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) navStatus = res.status();
    const u = new URL(res.url());
    if (['xhr', 'fetch'].includes(res.request().resourceType())) seen.push(`${res.status()} ${res.request().method()} ${u.hostname}${u.pathname}`);
    if (!/(^|\.)x\.com$/.test(u.hostname)) return;
    const name = u.pathname.match(/\/graphql\/[^/]+\/(\w+)/)?.[1];
    if (!name) return;
    if (RESPONSE_NAMES[op].test(name)) queue.push({ res, at: Date.now() });
    else if (res.status() === 429) sideRisk = 'rate_limited';
    if (op === 'timeline' && name === 'UserByScreenName' && res.ok())
      profileReads.push(res.json().then((b) => { profile = parseResponse(b); }, () => {}));
  };
  page.on('response', onResponse);

  let items = 0;
  let received = 0;
  const pageRisk = () => detectRisk({ pageUrl: page.url(), loggedIn: opts.loggedIn }) ?? sideRisk;
  const fail = async (status: RequestStatus, riskSignal: RiskSignal | null, note: string) => {
    await opts.onRecord({ status, riskSignal, parsed: EMPTY, latencyMs: Date.now() - mark, raw: null, note });
    return { items, risk: riskSignal, profile };
  };
  const waitResponse = async (ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end && !queue.length && !pageRisk();) await sleep(100);
  };

  try {
    try {
      const nav = await page.goto(urlFor(op, target), { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const risk = detectRisk({ httpStatus: nav?.status(), pageUrl: page.url(), loggedIn: opts.loggedIn });
      if (risk) return await fail('risk', risk, `打开页面返回 ${nav?.status()}`);
      if (nav && nav.status() >= 400) return await fail('http_error', null, `打开页面返回 ${nav.status()}`);
      for (const e of embeddedResponses(await nav?.text().catch(() => '') ?? '')) {
        if (RESPONSE_NAMES[op].test(e.name)) queue.push({ res: { status: 200, body: JSON.stringify(e.body) }, at: Date.now() });
        else if (op === 'timeline' && e.name === 'UserByScreenName') {
          const got = parseResponse(e.body);
          if (got.users.length || !profile) profile = got;
        }
      }
    } catch (e) {
      const risk = detectRisk({ httpStatus: navStatus, loggedIn: opts.loggedIn });
      if (risk) return await fail('risk', risk, `打开页面返回 ${navStatus}`);
      if (navStatus && navStatus >= 400) return await fail('http_error', null, `打开页面返回 ${navStatus}`);
      return await fail('http_error', null, (e as Error).message.split('\n')[0]!);
    }

    for (let idle = 0; idle < 3;) {
      await waitResponse(received ? between(pace.minMs, pace.maxMs) : pace.responseTimeoutMs);
      if (!queue.length) {
        const risk = pageRisk();
        if (risk) return await fail('risk', risk, `页面停在 ${new URL(page.url()).pathname}`);
        // 首屏一直没有预期响应：大概率是页面改版或登录墙，按解析失败计
        if (!received && opts.debugDir) await saveDebug(page, op, seen, opts.debugDir);
        if (!received) return await fail('parse_error', null, `没有收到 ${op} 的数据响应`);
        idle++;
      }
      while (queue.length) {
        const { res, at } = queue.shift()!;
        received++; idle = 0;
        const rec = await toRecord(res, at - mark, page.url(), opts.loggedIn);
        await opts.onRecord(rec);
        items += rec.parsed.posts.length;
        if (rec.riskSignal) return { items, risk: rec.riskSignal, profile };
        if (rec.status !== 'ok') return { items, risk: null, profile };
      }
      if (op === 'profile' || op === 'post' || items >= opts.limit) break;
      await sleep(between(pace.minMs, pace.maxMs));
      mark = Date.now();
      await page.mouse.move(between(400, 700), between(300, 600));
      await page.mouse.wheel(0, between(900, 2_200));
    }
    await Promise.all(profileReads);
    return { items, risk: sideRisk, profile };
  } finally {
    page.off('response', onResponse);
  }
}

/** 没收到预期数据时保存现场，供排查页面改版 */
async function saveDebug(page: Page, op: string, seen: string[], dir: string): Promise<void> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = join(dir, `${Date.now()}-${op}`);
    const text = (await page.innerText('body', { timeout: 5_000 })).slice(0, 3_000);
    writeFileSync(`${base}.txt`, `${new URL(page.url()).pathname}\n\n${text}\n\n--- 接口\n${seen.join('\n')}\n`);
    await page.screenshot({ path: `${base}.png`, timeout: 10_000 });
  } catch { /* 排查信息保存失败不影响采集结果 */ }
}

async function toRecord(res: Response | { status: number; body: string }, latencyMs: number, pageUrl: string, loggedIn: boolean): Promise<PageRecord> {
  let raw: string | null = null;
  let parsed = EMPTY;
  let broken = false;
  const http = 'body' in res && typeof res.body === 'string' ? res.status as number : (res as Response).status();
  try { raw = 'body' in res && typeof res.body === 'string' ? res.body : await (res as Response).text(); parsed = parseResponse(JSON.parse(raw)); } catch { broken = true; }
  const riskSignal = detectRisk({ httpStatus: http, pageUrl, errorCodes: parsed.errorCodes, loggedIn });
  const good = parsed.posts.length + parsed.users.length;
  const status: RequestStatus = riskSignal ? 'risk'
    : http >= 400 ? 'http_error'
    // 大响应里一条都没认出来，说明结构变了，不能当成「没有结果」
    : broken || (good === 0 && !parsed.unavailable && raw!.length > 20_000) || parsed.invalid / Math.max(1, good + parsed.invalid) > 0.2 ? 'parse_error' : 'ok';
  return { status, riskSignal, parsed, latencyMs, raw };
}
