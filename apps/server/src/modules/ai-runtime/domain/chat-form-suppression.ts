import { stickerFeedback } from '../../../platform/sticker-feedback.js';
import { voiceIntent } from './voice-request.js';

/**
 * 聊天里「不喜欢某一种形式」的会话压制（多样性草案 §1、对照表 v3 第 13 项）。
 *
 * - 只认用户在聊天里明确说出来的话（关键词 + 明确语义），不猜测、不推断。
 * - 只压制说的那一种形式（表情包 / 语音 / 拍一拍 / 照片），只针对这个用户 + 这个角色的当前会话。
 * - 用户后来明确要那种形式（「发表情包」「发语音」「拍拍我」「发张照片给我」），压制就恢复。
 * - 不是设置开关：不写任何设置表；每次从最近的用户消息里重新算，算出来的结果可检查
 *   （返回每条压制是被哪句话、在第几条触发的），误压不会悄悄一直留着。
 *
 * 「会话」在这里就是最近一段聊天记录（调用方传最近 N 条用户原话）；没有跨会话的持久状态。
 */
/** T-20261103g：新增 photo（私聊里分享的微博素材照片）。 */
export type ChatForm = 'sticker' | 'voice' | 'nudge' | 'photo';

export interface FormSuppression {
  form: ChatForm;
  /** 触发压制的用户原话（截短）。 */
  text: string;
  /** 在传入数组里的下标（越靠后越新）。 */
  index: number;
}

const DISLIKE: ReadonlyArray<{ form: ChatForm; re: RegExp }> = [
  { form: 'nudge', re: /别拍(我|拍)?|不要拍(我)?|别拍一拍|不喜欢被拍|别拍我了/u },
  {
    form: 'photo',
    re: /别(再)?发(张|一张)?(照片|图片|相片|图)|不要(再)?发(张|一张)?(照片|图片|相片|图)|别给我发(照片|图片|图)|不喜欢(你)?发(照片|图片)|不要(照片|图片)了/u,
  },
];

const REQUEST: ReadonlyArray<{ form: ChatForm; re: RegExp }> = [
  { form: 'nudge', re: /拍(一)?拍我|拍我一下|拍一拍我|拍拍我/u },
  // 照片的「要」得说清是要角色发：「我给你发张照片」是用户自己要发，不算。
  {
    form: 'photo',
    re: /给我发(张|一张|几张)?(照片|图片|相片)|发(张|一张|几张)(你的)?(照片|图片|相片)(给我|来|看看)|来(张|一张)(照片|图片)|(想|让我)看看?你的(照片|图片)|(?<!给)你发(张|一张)(照片|图片)/u,
  },
];

/**
 * 按时间顺序扫最近的用户原话：后说的覆盖先说的。
 * 返回当前仍被压制的形式 + 每条压制的来源（供检查 / 排查误压）。
 */
export function detectFormSuppressions(userTexts: readonly string[]): {
  suppressed: ReadonlySet<ChatForm>;
  reasons: FormSuppression[];
} {
  const active = new Map<ChatForm, FormSuppression>();
  userTexts.forEach((raw, index) => {
    const text = raw.normalize('NFKC');
    const decision = stickerFeedback(text);
    if (decision === 'off')
      active.set('sticker', { form: 'sticker', text: text.slice(0, 60), index });
    else if (
      decision !== undefined ||
      /^(?:请|给我)?发(?:个|张|一个|一张)?表情包[吧。！!]?$/u.test(text)
    )
      active.delete('sticker');
    const voice = voiceIntent(text);
    if (voice === 'avoid') active.set('voice', { form: 'voice', text: text.slice(0, 60), index });
    else if (voice === 'request') active.delete('voice');
    const disliked = new Set<ChatForm>();
    for (const { form, re } of DISLIKE) {
      if (re.test(text)) {
        disliked.add(form);
        active.set(form, { form, text: text.slice(0, 60), index });
      }
    }
    // 同一句话里既说「别发语音」又说「发表情包」时，各管各的；「别发语音」这句话本身
    // 不能因为含有「发语音」三个字就被当成「要语音」而恢复——同形式同句内，压制优先。
    for (const { form, re } of REQUEST) {
      if (!disliked.has(form) && re.test(text)) active.delete(form);
    }
  });
  return { suppressed: new Set(active.keys()), reasons: [...active.values()] };
}

export function isFormSuppressed(userTexts: readonly string[], form: ChatForm): boolean {
  return detectFormSuppressions(userTexts).suppressed.has(form);
}
