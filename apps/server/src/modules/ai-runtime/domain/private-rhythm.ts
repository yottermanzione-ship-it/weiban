import type { WeibanCardData, LegacyCharacterCard } from '@weiban/contracts';
/** 轻人设只给固定的表达提示，不插入角色卡原文、示例、作者要求或第三方自定义指令。 */
export function privateRhythm(
  card: WeibanCardData | null | undefined,
  legacy?: LegacyCharacterCard | null,
) {
  const source = (
    card?.speech.tone ?? [legacy?.speakingStyle, legacy?.styleChatStyle].filter(Boolean).join(' ')
  ).slice(0, 1200);
  const parts: string[] = [];
  const length = card?.speech.sentenceLength;
  if (
    length === 'veryShort' ||
    length === 'short' ||
    (!length && /寡言|短句|言简意赅|惜字|话少/u.test(source))
  )
    parts.push('平常话少，一两句就说清楚。别突然开始写长段独白。');
  else if (length === 'long' || (!length && /长句|细说|话多|健谈/u.test(source)))
    parts.push('习惯把一个意思慢慢讲完整，把原因或小细节顺着讲下去。');
  if (/冷静|克制|内敛|清冷|慢热|冷淡|沉稳|沉默寡言|高冷/u.test(source))
    parts.push('保持克制，用记得的小事表达在意，不堆昵称和感叹词。');
  else if (/爱开玩笑|调侃|俏皮|幽默|活泼|逗趣|爱笑/u.test(source))
    parts.push('接得住玩笑时顺着对方的话轻轻打趣，认真说事时就收一收。');
  else if (/直接|爽朗|直率|坦率|直白|干脆/u.test(source))
    parts.push('有自己的态度，先直接说想法，再顺着眼前的话往下聊。');
  else if (/细腻|温柔|柔和|耐心|温和|温暖/u.test(source))
    parts.push('语气柔和，先回应对方刚说的那个细节，少讲道理。');
  if (card?.speech.emojiHabit?.frequency === 'none') parts.push('不用表情符号。');
  return parts.join('');
}
