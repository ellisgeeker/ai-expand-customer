import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type BrowserContext } from 'playwright-core';
import type { AccountConfig, ProxyConfig } from '../../../scraper/config.ts';
import { enforceReadOnly } from '../collect.ts';

const CHROME = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

/** 每个账号固定配置目录、出口 IP、语言、时区和窗口大小 */
export async function openAccountContext(a: AccountConfig, dir: string, opts: { headless: boolean; readOnly: boolean }): Promise<BrowserContext> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: opts.headless, proxy: a.proxy,
    locale: a.locale, timezoneId: a.timezone, viewport: { width: 1366, height: 820 },
  });
  if (opts.readOnly) await enforceReadOnly(ctx);
  return ctx;
}

/** 登录 cookie 是否已写入磁盘（Chrome 约 30 秒写一次）。只查名称，不读取值 */
export function sessionSaved(dir: string, host = 'x.com'): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'ck-')); // Chrome 运行时会锁住原文件，复制后再查
  try {
    copyFileSync(join(dir, 'Default/Cookies'), join(tmp, 'c'));
    const db = new DatabaseSync(join(tmp, 'c'), { readOnly: true });
    try {
      return db.prepare("select 1 from cookies where name = 'auth_token' and host_key in (?, ?)").get(host, `.${host}`) !== undefined;
    } finally { db.close(); }
  } catch { return false; } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * 人工登录用的普通 Chrome：不受程序控制，验证全部由人完成；和爬虫共用同一个配置目录。
 * 用户退出 Chrome 后返回。两个密钥参数与 Playwright 的默认值一致，否则爬虫读不出保存的 cookie。
 */
export async function openManualChrome(a: AccountConfig, dir: string, url: string, signal: AbortSignal, onSaved: () => void, host?: string): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const args = [`--user-data-dir=${dir}`, '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check',
    `--lang=${a.locale}`, '--window-size=1366,900', ...(a.proxy ? [`--proxy-server=${a.proxy.server}`] : []), url];
  const child = spawn(CHROME, args, { stdio: 'ignore', env: { ...process.env, TZ: a.timezone } });
  const kill = () => child.kill('SIGTERM');
  signal.addEventListener('abort', kill, { once: true });
  const timer = setInterval(() => { if (sessionSaved(dir, host)) { clearInterval(timer); onSaved(); } }, 2_000);
  try {
    await new Promise<void>((ok, bad) => { child.once('error', bad); child.once('exit', () => ok()); });
  } finally { clearInterval(timer); signal.removeEventListener('abort', kill); }
}

/** 打开 X 之前先确认出口 IP；不一致就不能继续，否则账号会和别的网络关联 */
export async function assertEgressIp(ctx: BrowserContext, expected: string): Promise<void> {
  // 必须用页面访问：ctx.request 不走系统代理，查到的可能不是 X 看到的 IP
  const page = await ctx.newPage();
  let actual = '';
  try {
    const res = await page.goto('https://api.ipify.org', { timeout: 20_000 });
    if (res?.ok()) actual = (await page.innerText('body')).trim();
  } finally { await page.close(); }
  if (actual !== expected) throw new Error(`出口 IP 不符：预期 ${expected}，实际 ${actual.slice(0, 60) || '查询失败'}`);
}

export async function isLoggedIn(ctx: BrowserContext): Promise<boolean> {
  return (await ctx.cookies('https://x.com')).some((c) => c.name === 'auth_token' && c.value);
}

export async function openGuestContext(opts: { headless: boolean; proxy?: ProxyConfig }): Promise<{ ctx: BrowserContext; close(): Promise<void> }> {
  const browser = await chromium.launch({ channel: 'chrome', headless: opts.headless, proxy: opts.proxy });
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 820 } });
  await enforceReadOnly(ctx);
  return { ctx, close: () => browser.close() };
}
