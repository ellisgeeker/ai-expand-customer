import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import * as schema from './schema.ts';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
export interface DbHandle { db: Db; close(): Promise<void> }

const migrationsFolder = join(import.meta.dirname, '../../drizzle');

/** 有 DATABASE_URL 时用 PostgreSQL，否则用内嵌 PGlite（单进程，用锁文件防止两个进程同时打开） */
export async function openDb(opts: { url?: string; dir?: string }): Promise<DbHandle> {
  if (opts.url) {
    const { default: postgres } = await import('postgres');
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const { migrate } = await import('drizzle-orm/postgres-js/migrator');
    const sql = postgres(opts.url, { onnotice: () => {} });
    const db = drizzle(sql, { schema });
    await migrate(db, { migrationsFolder });
    return { db: db as unknown as Db, close: () => sql.end() };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  const release = opts.dir ? lock(opts.dir) : () => {};
  try {
    const client = new PGlite(opts.dir);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder });
    return { db: db as unknown as Db, close: async () => { await client.close(); release(); } };
  } catch (e) { release(); throw e; }
}

function lock(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const file = `${dir}.lock`;
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8'));
    if (isAlive(pid)) throw new Error(`内嵌数据库正被进程 ${pid} 使用（爬虫在运行？）。先停止它，或配置 DATABASE_URL 使用 PostgreSQL。`);
    rmSync(file);
  }
  writeFileSync(file, String(process.pid), { flag: 'wx' });
  return () => rmSync(file, { force: true });
}
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
