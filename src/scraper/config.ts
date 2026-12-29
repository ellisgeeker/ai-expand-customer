import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

const Proxy = Type.Object({
  server: Type.String({ pattern: '^(http|https|socks5)://' }),
  username: Type.Optional(Type.String()), password: Type.Optional(Type.String()),
}, { additionalProperties: false });
const Account = Type.Object({
  handle: Type.String({ pattern: '^\\w{1,20}$' }),
  region: Type.String(), timezone: Type.String(), locale: Type.String(),
  registeredAt: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  activeHours: Type.Tuple([Type.Integer({ minimum: 0, maximum: 24 }), Type.Integer({ minimum: 0, maximum: 24 })]),
  dailyQuota: Type.Integer({ minimum: 1, maximum: 2000 }),
  egressIp: Type.String({ minLength: 3 }),
  proxy: Type.Optional(Proxy),
  direct: Type.Optional(Type.Literal(true)), // 显式声明走本机网络；和 proxy 二选一，最多 1 个账号
}, { additionalProperties: false });
const File = Type.Object({
  accounts: Type.Array(Account),
  guest: Type.Optional(Type.Object({ proxy: Proxy })),
  keywords: Type.Array(Type.String({ minLength: 1 })),
}, { additionalProperties: false });
export type AccountConfig = Static<typeof Account>;
export type ProxyConfig = Static<typeof Proxy>;
export type ScraperFile = Static<typeof File>;

export function parseScraperFile(raw: unknown): ScraperFile {
  const issues: string[] = [];
  if (!Value.Check(File, raw)) {
    for (const e of Value.Errors(File, raw)) issues.push(`${e.instancePath || '/'}：${e.message}`);
    throw new Error(`爬虫配置不合法：\n- ${issues.join('\n- ')}`);
  }
  const dup = (label: string, xs: string[]) => {
    const d = xs.filter((x, i) => xs.indexOf(x) !== i);
    if (d.length) issues.push(`${label}重复，每个账号必须独立：${[...new Set(d)].join('、')}`);
  };
  dup('账号', raw.accounts.map((a) => a.handle.toLowerCase()));
  dup('出口 IP ', raw.accounts.map((a) => a.egressIp));
  for (const a of raw.accounts) if (Boolean(a.proxy) === Boolean(a.direct)) issues.push(`${a.handle}：proxy 和 direct 必须填且只能填一个`);
  if (raw.accounts.filter((a) => a.direct).length > 1) issues.push('最多 1 个账号可以走本机网络（direct），否则账号之间会因为同一个 IP 被关联');
  for (const a of raw.accounts) {
    try { new Intl.DateTimeFormat('en', { timeZone: a.timezone }); } catch { issues.push(`${a.handle}：时区不合法`); }
    if (Number.isNaN(Date.parse(a.registeredAt))) issues.push(`${a.handle}：注册日期不合法`);
  }
  if (issues.length) throw new Error(`爬虫配置不合法：\n- ${issues.join('\n- ')}`);
  return raw;
}

const root = join(import.meta.dirname, '../..');
export const DATA_DIR = resolve(root, process.env.DATA_DIR ?? 'data');
export const CONFIG_PATH = resolve(root, process.env.SCRAPER_CONFIG ?? 'config/accounts.json');
export const profileDir = (handle: string) => join(DATA_DIR, 'profiles', handle);

export function loadScraperFile(): ScraperFile {
  if (!existsSync(CONFIG_PATH)) throw new Error(`找不到 ${CONFIG_PATH}，请复制 config/accounts.example.json 后填写`);
  chmodSync(CONFIG_PATH, 0o600); // 含代理密码
  return parseScraperFile(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')));
}
