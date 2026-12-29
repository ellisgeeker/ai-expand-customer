import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';

const pct = (a: number, b: number) => b ? `${(a / b * 100).toFixed(1)}%` : '—';
const cell = (s: unknown) => String(s ?? '—').replace(/[|\n\r]+/g, ' ');

/** 某个 UTC 日的账号存活和数据质量报告（Markdown） */
export async function buildReport(db: Db, day: string): Promise<string> {
  const rows = async (q: ReturnType<typeof sql>) => {
    const r = await db.execute(q) as unknown as { rows?: any[] } & any[];
    return (r.rows ?? [...r]) as any[];
  };
  const from = `${day}T00:00:00Z`;
  const inDay = sql`created_at >= ${from}::timestamptz and created_at < ${from}::timestamptz + interval '1 day'`;
  const accounts = await rows(sql`
    select a.handle, a.status, a.last_risk_signal, a.cooling_until,
      coalesce(d.items,0)::int items, coalesce(d.reqs,0)::int reqs, coalesce(d.ok,0)::int ok, coalesce(d.risks,0)::int risks, coalesce(d.kinds,'') kinds,
      coalesce(round(extract(epoch from (case when a.status='retired' then a.last_risk_at else now() end) - f.first)/86400, 1),0)::float days
    from scraper_accounts a
    left join (select account_id, sum(items_returned) items, count(*) reqs, count(*) filter (where status='ok') ok,
        count(risk_signal) risks, string_agg(distinct risk_signal, ', ') kinds from scraper_requests where ${inDay} group by 1) d on d.account_id=a.id
    left join (select account_id, min(created_at) first from scraper_requests group by 1) f on f.account_id=a.id
    order by a.handle`);
  const ops = await rows(sql`select channel, operation, count(*)::int reqs, count(*) filter (where status='ok')::int ok,
      count(*) filter (where status='parse_error')::int parse, sum(items_returned)::int items, sum(items_new)::int fresh, sum(items_invalid)::int invalid,
      round(avg(latency_ms))::int latency from scraper_requests where ${inDay} group by 1,2 order by 1,2`);
  const [p] = await rows(sql`select count(*)::int n, count(lang)::int lang, count(conversation_id)::int conv,
      count(*) filter (where public_metrics ? 'impression_count')::int views, count(*) filter (where text <> '')::int txt from x_posts where ${inDay}`);
  const [u] = await rows(sql`select count(*)::int n, count(nullif(description,''))::int bio, count(nullif(location,''))::int loc, count(registered_at)::int reg from x_users where ${inDay}`);
  const sample = await rows(sql`select p.id, u.username, p.lang, left(p.text, 120) txt, p.public_metrics m from x_posts p left join x_users u on u.id=p.author_id
      where p.created_at >= ${from}::timestamptz and p.created_at < ${from}::timestamptz + interval '1 day' order by random() limit 20`);
  const items = ops.reduce((s, o) => s + o.items, 0);
  const fresh = ops.reduce((s, o) => s + o.fresh, 0);
  const invalid = ops.reduce((s, o) => s + o.invalid, 0);
  const table = (head: string[], body: unknown[][]) => body.length
    ? [head, head.map(() => '---'), ...body].map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n') : '无数据';
  return `# 爬虫日报 ${day}（UTC）

读取 ${items} 条，去重后新增 ${fresh} 条，重复率 ${pct(items - fresh, items)}，校验不合格 ${invalid} 条。

## 账号

${table(['账号', '当前状态', '读取', '请求', '成功率', '风控信号', '存活天数'], accounts.map((a) => [a.handle, a.status, a.items, a.reqs, pct(a.ok, a.reqs), a.risks ? `${a.risks}（${a.kinds}）` : 0, a.days]))}

## 操作

${table(['通道', '操作', '请求', '成功率', '解析失败', '读取', '新增', '平均耗时 ms'], ops.map((o) => [o.channel, o.operation, o.reqs, pct(o.ok, o.reqs), o.parse, o.items, o.fresh, o.latency]))}

## 字段完整率

${table(['数据', '数量', '字段'], [
    ['帖子', p.n, `正文 ${pct(p.txt, p.n)}，语种 ${pct(p.lang, p.n)}，会话 ID ${pct(p.conv, p.n)}，浏览量 ${pct(p.views, p.n)}`],
    ['用户', u.n, `简介 ${pct(u.bio, u.n)}，地区 ${pct(u.loc, u.n)}，注册时间 ${pct(u.reg, u.n)}（简介和地区可能本来就没填）`]])}

## 随机样本

${table(['帖子', '作者', '语种', '正文', '赞 / 回复'], sample.map((s) => [s.id, s.username, s.lang, s.txt, `${s.m.like_count} / ${s.m.reply_count}`]))}
`;
}

export async function writeReport(db: Db, dataDir: string, day: string): Promise<string> {
  const dir = join(dataDir, 'reports');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${day}.md`);
  writeFileSync(file, await buildReport(db, day));
  return file;
}
export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
