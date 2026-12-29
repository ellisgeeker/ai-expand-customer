import { bigint, customType, index, integer, jsonb, numeric, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const id = () => bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () => ts('updated_at').notNull().defaultNow().$onUpdate(() => new Date());

export type AccountStatus = 'registered' | 'warming' | 'active' | 'cooling' | 'verify_pending' | 'retired';
export type Operation = 'search' | 'replies' | 'timeline' | 'following' | 'profile' | 'post';
export type RequestStatus = 'ok' | 'parse_error' | 'http_error' | 'risk';

// scraper_accounts / scraper_requests 对齐 specs/001-backend-foundation/data-model.md 第 3 节
export const scraperAccounts = pgTable('scraper_accounts', {
  id: id(),
  handle: text('handle').notNull().unique(),
  status: text('status').$type<AccountStatus>().notNull().default('registered'),
  healthScore: numeric('health_score', { precision: 5, scale: 2 }).notNull().default('100'),
  egressIp: text('egress_ip'),
  region: text('region'),
  profileDir: text('profile_dir'),
  credentialsEncrypted: bytea('credentials_encrypted'),
  dailyQuotaJson: jsonb('daily_quota_json').notNull().default({}),
  coolingUntil: ts('cooling_until'),
  lastRiskSignal: text('last_risk_signal'),
  lastRiskAt: ts('last_risk_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('scraper_accounts_status_idx').on(t.status), index('scraper_accounts_status_health_idx').on(t.status, t.healthScore.desc())]);

export const scraperRequests = pgTable('scraper_requests', {
  id: id(),
  channel: text('channel').$type<'guest' | 'browser'>().notNull(),
  accountId: bigint('account_id', { mode: 'number' }).references(() => scraperAccounts.id),
  operation: text('operation').$type<Operation>().notNull(),
  itemsReturned: integer('items_returned').notNull().default(0),
  // 阶段 1 追加：用于计算去重率和解析失败率
  itemsNew: integer('items_new').notNull().default(0),
  itemsInvalid: integer('items_invalid').notNull().default(0),
  latencyMs: integer('latency_ms'),
  status: text('status').$type<RequestStatus>().notNull(),
  riskSignal: text('risk_signal'),
  rawObjectKey: text('raw_object_key'),
  createdAt: createdAt(),
}, (t) => [
  index('scraper_requests_created_idx').on(t.createdAt),
  index('scraper_requests_account_idx').on(t.accountId, t.createdAt),
  index('scraper_requests_op_idx').on(t.operation, t.status, t.createdAt),
]);

// 阶段 1 的数据样本表，只用于评估数据质量；阶段 4 由 leads / signals 取代
export const xPosts = pgTable('x_posts', {
  id: text('id').primaryKey(),
  authorId: text('author_id').notNull(),
  conversationId: text('conversation_id'),
  text: text('text').notNull(),
  lang: text('lang'),
  publicMetrics: jsonb('public_metrics').notNull(),
  postedAt: ts('posted_at').notNull(),
  source: text('source').$type<Operation>().notNull(),
  query: text('query'),
  createdAt: createdAt(),
}, (t) => [index('x_posts_query_idx').on(t.query), index('x_posts_created_idx').on(t.createdAt)]);

export const xUsers = pgTable('x_users', {
  id: text('id').primaryKey(),
  username: text('username').notNull(),
  name: text('name'),
  description: text('description'),
  location: text('location'),
  protected: text('protected').$type<'yes' | 'no'>().notNull().default('no'),
  publicMetrics: jsonb('public_metrics').notNull(),
  registeredAt: ts('registered_at'),
  timelineFetchedAt: ts('timeline_fetched_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('x_users_username_idx').on(t.username)]);
