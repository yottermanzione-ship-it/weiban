import { z } from 'zod';
import { API_PREFIX, Id, LocalDate, Timestamp, defineEndpoint } from '../common.js';

export const MuseWeiboSubmission = z
  .object({
    characterId: Id,
    authorNickname: z.string().trim().min(1).max(120),
    /** 手机分享链接不带作者 ID，由连接器从同一条原帖的资料提交。 */
    authorWeiboId: z
      .string()
      .regex(/^\d{5,20}$/u)
      .optional(),
    sourceUrl: z.url().max(300),
    publishedOn: LocalDate,
    /** 原文；保留段落及前后空白。 */
    text: z.string().max(2000).default(''),
    /** 按原帖顺序提交公开原图。缺省兼容既有文字投稿，超过九张明确拒绝。 */
    images: z
      .array(z.object({ url: z.url({ protocol: /^https$/ }).max(2000) }).strict())
      .max(9)
      .optional(),
  })
  .strict();
export type MuseWeiboSubmission = z.infer<typeof MuseWeiboSubmission>;

export const MuseWeiboReceipt = z.object({
  receiptId: Id,
  characterId: Id,
  state: z.enum(['queued', 'publishing', 'published', 'blocked', 'withdrawn', 'failed']),
  acceptedAt: Timestamp,
  imageCount: z.number().int().min(0).max(9).optional(),
  storedImageCount: z.number().int().min(0).max(9).optional(),
  lastError: z.string().nullable().optional(),
  /** 一份稿件已领取的图片处理轮次，进程中断也计数。 */
  imageAttempts: z.number().int().min(0).max(6).optional(),
  maxImageAttempts: z.literal(6).optional(),
  /** 当前失败图片的位置，从 1 开始。 */
  failedImageIndex: z.number().int().min(1).max(9).nullable().optional(),
});
export type MuseWeiboReceipt = z.infer<typeof MuseWeiboReceipt>;

export const MuseWeiboBindingQuery = z.object({ cursor: Id.optional() }).strict();
export type MuseWeiboBindingQuery = z.infer<typeof MuseWeiboBindingQuery>;

export const MuseWeiboBindingPage = z
  .object({
    items: z.array(
      z
        .object({
          characterId: Id,
          name: z.string(),
          authorNickname: z.string(),
          authorWeiboId: z
            .string()
            .regex(/^\d{5,20}$/u)
            .nullable(),
        })
        .strict(),
    ),
    /** 可能有空页。持续请求到 nextCursor 为 null。 */
    nextCursor: Id.nullable(),
  })
  .strict();
export type MuseWeiboBindingPage = z.infer<typeof MuseWeiboBindingPage>;

export const MuseWeiboAdminEndpoints = {
  bindings: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/ecology/muse-weibo/bindings`,
    auth: 'admin',
    query: MuseWeiboBindingQuery,
    response: MuseWeiboBindingPage,
    summary: '分页读取可投稿的公开预设角色与微博绑定。可能有空页，继续读取至 nextCursor 为 null。',
  }),
  submit: defineEndpoint({
    method: 'POST',
    path: `${API_PREFIX}/admin/ecology/muse-weibo`,
    auth: 'admin',
    body: MuseWeiboSubmission,
    response: MuseWeiboReceipt,
    summary: 'Muse 投稿已核实的公开微博（202）。同一角色同一帖子重试返回同一回执。',
  }),
  get: defineEndpoint({
    method: 'GET',
    path: `${API_PREFIX}/admin/ecology/muse-weibo/:receiptId`,
    auth: 'admin',
    params: z.object({ receiptId: Id }),
    response: MuseWeiboReceipt,
    summary: '查微博入库及发布进度，仅返回回执元数据。',
  }),
} as const;
