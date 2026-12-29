import { Type, type Static } from 'typebox';

// 字段对齐 X API v2，便于以后更换数据来源
export const XPost = Type.Object({
  id: Type.String({ pattern: '^\\d+$' }),
  author_id: Type.String({ pattern: '^\\d+$' }),
  conversation_id: Type.Optional(Type.String()),
  text: Type.String(),
  lang: Type.Optional(Type.String()),
  created_at: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T' }),
  public_metrics: Type.Object({
    like_count: Type.Number(), reply_count: Type.Number(), retweet_count: Type.Number(),
    quote_count: Type.Number(), impression_count: Type.Optional(Type.Number()),
  }),
});
export type XPost = Static<typeof XPost>;

export const XUser = Type.Object({
  id: Type.String({ pattern: '^\\d+$' }),
  username: Type.String({ minLength: 1 }),
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  location: Type.Optional(Type.String()),
  created_at: Type.Optional(Type.String()),
  protected: Type.Boolean(),
  public_metrics: Type.Object({
    followers_count: Type.Number(), following_count: Type.Number(), tweet_count: Type.Number(),
  }),
});
export type XUser = Static<typeof XUser>;
