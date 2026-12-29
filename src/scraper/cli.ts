import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../db/client.ts';
import { DAY, readCapReached } from '../adapters/x-data/accounts/policy.ts';
import { assertEgressIp, isLoggedIn, openAccountContext, openGuestContext, openManualChrome } from '../adapters/x-data/browser/session.ts';
import type { CollectOp } from '../adapters/x-data/collect.ts';
import { DATA_DIR, loadScraperFile, profileDir, type AccountConfig, type ProxyConfig } from './config.ts';
import { buildReport, utcDay, writeReport } from './report.ts';
import { blockedReason, execute, log, nap, runAccount, runSession } from './runner.ts';
import { Store } from './store.ts';
import { TaskSource } from './tasks.ts';

const HELP = `用法：npm run scraper -- <命令>
  login <账号>                          打开浏览器，人工登录（经该账号的固定 IP）
  try <账号> <search|replies|timeline> <目标> [--limit 20] [--headed]   联调：单次采集
  guest <profile|post> <用户名|帖子ID>... [--allow-direct] [--headed]     未登录通道
  run [--once] [--headed]               全部账号按配额采集；--once 每个账号只跑一次会话
  report [--day YYYY-MM-DD]             生成日报（UTC 日）
  resume <账号>                         人工处理完验证后恢复账号
  resume-op <操作>                      修好解析后恢复该操作`;

const { values: v, positionals: [cmd, ...args] } = parseArgs({ allowPositionals: true, options: {
  limit: { type: 'string', default: '20' }, headed: { type: 'boolean', default: false }, once: { type: 'boolean', default: false },
  'allow-direct': { type: 'boolean', default: false }, day: { type: 'string', default: utcDay() },
} });
const headless = !v.headed;

const stop = new AbortController();
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { if (stop.signal.aborted) process.exit(1); log('正在停止，等当前任务结束…'); stop.abort(); });

function find(accounts: AccountConfig[], handle?: string): AccountConfig {
  const a = accounts.find((x) => x.handle.toLowerCase() === handle?.toLowerCase());
  if (!a) throw new Error(`配置里没有账号 ${handle ?? '（未指定）'}`);
  return a;
}
async function withStore<T>(fn: (s: Store) => Promise<T>, accounts: AccountConfig[] = []): Promise<T> {
  const h = await openDb({ url: process.env.DATABASE_URL, dir: join(DATA_DIR, 'pg') });
  try { const s = new Store(h.db, DATA_DIR); await s.syncAccounts(accounts, profileDir); await s.cleanup(); return await fn(s); } finally { await h.close(); }
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'login': {
      const a = find(loadScraperFile().accounts, args[0]);
      const dir = profileDir(a.handle);
      // 程序控制的浏览器只用来查出口 IP 和检查本地会话，不访问 X
      const check = async <T>(fn: (c: Awaited<ReturnType<typeof openAccountContext>>) => Promise<T>) => {
        const c = await openAccountContext(a, dir, { headless: true, readOnly: true });
        try { return await fn(c); } finally { await c.close(); }
      };
      await check((c) => assertEgressIp(c, a.egressIp));
      log('已打开普通 Chrome，请人工登录。登录后先不要关，等这里提示「会话已写入」');
      await openManualChrome(a, dir, 'https://x.com/login', stop.signal, () => log('会话已写入，现在可以按 Cmd+Q 退出这个 Chrome'));
      if (!await check(isLoggedIn)) throw new Error('没有检测到登录会话');
      log(`${a.handle} 登录成功，会话已保存`);
      return;
    }
    case 'try': {
      const cfg = loadScraperFile();
      const a = find(cfg.accounts, args[0]);
      const op = args[1] as CollectOp; const target = args.slice(2).join(' ');
      if (!['search', 'replies', 'timeline'].includes(op) || !target) throw new Error(HELP);
      return withStore(async (s) => {
        const st = await blockedReason(s, a, cfg.accounts.map((x) => x.handle));
        if ('reason' in st) throw new Error(st.reason);
        const row = await s.account(a.handle);
        const ctx = await openAccountContext(a, profileDir(a.handle), { headless, readOnly: true });
        try {
          await assertEgressIp(ctx, a.egressIp);
          if (!await isLoggedIn(ctx)) throw new Error('还没有登录，请先执行 login');
          const r = await execute(s, ctx, { op, target, limit: Math.min(Number(v.limit) || 20, st.quota) }, { accountId: row.id });
          log(`${r.items} 条，新 ${r.fresh}，${r.ok ? '成功' : `失败：${[r.risk, r.note].filter(Boolean).join('，')}`}`);
          if (!r.ok) process.exitCode = 1;
        } finally { await ctx.close(); }
      }, cfg.accounts);
    }
    case 'guest': {
      const op = args[0] as CollectOp; const targets = args.slice(1);
      if (!['profile', 'post'].includes(op) || !targets.length) throw new Error(HELP);
      let proxy: ProxyConfig | undefined;
      if (v['allow-direct']) {
        if (targets.length > 5) throw new Error('--allow-direct 只用于开发期少量验证，一次最多 5 个');
      } else {
        proxy = loadScraperFile().guest?.proxy;
        if (!proxy) throw new Error('未登录通道没有配置代理（guest.proxy）；开发期少量验证可加 --allow-direct');
      }
      return withStore(async (s) => {
        const { ctx, close } = await openGuestContext({ headless, proxy });
        try {
          for (const [i, target] of targets.entries()) {
            if (readCapReached(await s.total24h())) throw new Error('达到全系统 24 小时读取上限');
            if (await s.operationPaused(op)) throw new Error(`${op} 解析失败率过高，已暂停；修复后执行 resume-op ${op}`);
            const r = await execute(s, ctx, { op, target, limit: 1 }, { accountId: null });
            log(`${op} ${target} → ${r.ok ? '成功' : `失败：${[r.risk, r.note].filter(Boolean).join('，')}`}，帖子 ${r.items}`);
            if (!r.ok) process.exitCode = 1;
            if (r.risk) break;
            if (i < targets.length - 1) await nap(3_000 + Math.random() * 5_000, stop.signal);
          }
        } finally { await close(); }
      });
    }
    case 'run': {
      const cfg = loadScraperFile();
      if (!cfg.accounts.length || !cfg.keywords.length) throw new Error('至少需要 1 个账号和 1 个关键词');
      return withStore(async (store) => {
        const handles = cfg.accounts.map((a) => a.handle);
        const deps = { store, tasks: new TaskSource(store, cfg.keywords), handles, signal: stop.signal, headless };
        const daily = setInterval(() => {
          void (async () => { await store.cleanup(); await writeReport(store.db, DATA_DIR, utcDay(new Date(Date.now() - DAY))); await writeReport(store.db, DATA_DIR, utcDay()); })()
            .catch((e: Error) => log(`日报生成失败：${e.message}`));
        }, 3_600_000);
        const results = await Promise.allSettled(cfg.accounts.map(async (a, i) => {
          await nap(i * (30_000 + Math.random() * 60_000), stop.signal); // 错开启动
          if (stop.signal.aborted) return;
          if (!v.once) return runAccount(a, deps);
          const st = await blockedReason(store, a, handles);
          if ('reason' in st) return log(`[${a.handle}] 跳过：${st.reason}`);
          return runSession(a, deps);
        }));
        clearInterval(daily);
        for (const [i, r] of results.entries()) if (r.status === 'rejected') { log(`[${handles[i]}] ${(r.reason as Error).message}`); process.exitCode = 1; }
        log(`日报：${await writeReport(store.db, DATA_DIR, utcDay())}`);
      }, cfg.accounts);
    }
    case 'report':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.day)) throw new Error('--day 格式为 YYYY-MM-DD');
      return withStore(async (s) => { await writeReport(s.db, DATA_DIR, v.day); console.log(await buildReport(s.db, v.day)); });
    case 'resume': {
      const cfg = loadScraperFile();
      const a = find(cfg.accounts, args[0]);
      return withStore(async (s) => { await s.resumeAccount(a); log(`${a.handle} 已恢复`); }, cfg.accounts);
    }
    case 'resume-op': {
      const op = args[0] as CollectOp;
      if (!['search', 'replies', 'timeline', 'profile', 'post'].includes(op)) throw new Error(HELP);
      return withStore(async (s) => { s.resumeOperation(op); log(`${op} 已恢复`); });
    }
    default: console.log(HELP); if (cmd) process.exitCode = 1;
  }
}
main().catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
