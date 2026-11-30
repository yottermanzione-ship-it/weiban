import type { AiStickerFrequency } from '@weiban/contracts';

const sticker = '(?:表情包|贴图|表情贴纸)';
const particle = '(?:了|啦|吧|哦|哈|呀|啊)?';
const end = particle + '$';
const more = '(?:多|常)(?:发|用)(?:一些|一点|点|几个|几张)?';
const less = '(?:少(?:发|用)(?:一些|一点|点|几个|几张)?|偶尔(?:发|用)(?:一下)?|降低频率)';
const prefix =
  '^(?:也)?(?:(?:请|麻烦)?你(?:们)?|请|麻烦你)?(?:以后|今后|往后|从现在起|平时|以后都)?(?:你(?:们)?)?';
const allow = '(?:可以|能|希望你|想让你)?';
const send = '(?:给我)?(?:发|用)(?:给我)?';
const matches = (pattern: string, text: string) => new RegExp(pattern, 'u').test(text);

/** In a normal direct chat this exact future request can stand alone. */
export function isStandaloneStickerReduction(raw: string): boolean {
  return raw.length <= 32 && /^以后[，,]?\s*少发点[。.!！]?$/u.test(raw.trim());
}

const otherMedia = '(?:消息|照片|相片|图片|语音|文字|视频)';
const sendOtherMedia = new RegExp(
  '(?:发送?|传|分享)(?:过来|来|给我|给你)?(?:这么多|那么多|一些|一点|几|两|一|点|些)?(?:张|条|段|个)?(?:你的|我的)?' +
    otherMedia +
    '|' +
    otherMedia +
    '(?:以后)?(?:你)?(?:可以|不用|不要|别)?(?:再|多|少)?(?:发|传|分享)',
  'u',
);

/** A neighbouring request to send a different kind of message supplies its own topic. */
export function mentionsSendingOtherMedia(text: string): boolean {
  return !matches(sticker, text) && sendOtherMedia.test(text);
}

/** Only a direct instruction about this chat's library stickers can change a lasting preference. */
export function stickerFeedback(
  raw: string,
  repliesToRoleSticker = false,
): AiStickerFrequency | 'undo' | null | undefined {
  if (raw.length > 180 || (!repliesToRoleSticker && !/(?:表情包|贴图|表情贴纸)/u.test(raw)))
    return undefined;
  let text = raw.normalize('NFKC').trim();
  // Chinese polite imperatives often end with a question mark. Only accept direct frequency requests.
  const polite =
    /^(?:你(?:们)?)?(?:以后)?(?:能不能|可不可以|可以)([^。！？?]{1,48}?)(?:吗|么)?[?？]?$/u.exec(
      text,
    );
  if (polite && /(?:少发|多发|别再发|不要再发|偶尔发)/u.test(polite[1]!)) text = polite[1]!;
  const concession =
    /^(?:我(?:很|非常)?喜欢|我不是不喜欢)(?:你发的)?(?:表情包|贴图|表情贴纸)[，,](?:但是|可是|不过|只是|就是|但)(?:我)?(?:希望|想让)?(?:你)?(少发(?:些|点|一些|一点)?)(?:[。！!])?$/u.exec(
      text,
    );
  if (concession) text = '表情包' + concession[1]!;
  if (
    /[“”「」『』"'？?]|(?:他说|她说|他们说|朋友说|朋友希望|转述|假如|如果|不是说|并不是|并非|不要理解成)/u.test(
      text,
    )
  )
    return undefined;
  // A new, explicit decision after an earlier one takes precedence. Keep the topic for ellipsis.
  const correction = /^(?:之前|以前|刚才|原来)([^。！？]{1,45})[，,。](?:但|不过)?现在(.+)$/u.exec(
    text,
  );
  if (correction && matches(sticker, correction[1]!)) {
    text = correction[2]!;
    repliesToRoleSticker = true;
  }
  text = text.replace(/[\s，,。！!、]/gu, '');
  if (
    !text ||
    /(?:我给你|我发给|这[一张个]|那[一张个]|这个|那个|今天|这次|这回|先别|暂时|能不能教|怎么|为什么)/u.test(
      text,
    )
  )
    return undefined;
  // A quoted role sticker supplies only the topic. Never use the text of a quoted message.
  if (!matches(sticker, text) && repliesToRoleSticker) text = '表情包' + text;
  if (!matches(sticker, text)) return undefined;
  if (
    matches(
      '^(?:请)?撤销(?:刚才|上次)?(?:的)?' + sticker + '(?:偏好|设置|频率|调整|要求)' + end,
      text,
    )
  )
    return 'undo';
  if (
    matches(
      prefix +
        '(?:把)?' +
        sticker +
        '(?:频率)?(?:改回|恢复|跟随|用)(?:全局)?默认(?:设置|频率)?' +
        end,
      text,
    )
  )
    return null;
  if (
    matches(
      prefix + '(?:(?:别|不要|不用|不想让你)(?:再)?' + send + '|不需要|不要)' + sticker + end,
      text,
    ) ||
    matches('^(?:我)?不喜欢(?:你(?:给我)?发的?)?' + sticker + end, text) ||
    matches(prefix + sticker + '(?:就)?(?:不要|不用|别)(?:再)?(?:发|用)?' + end, text)
  )
    return 'off';
  if (
    matches(prefix + sticker + '(?:发得太多了?|太多了|太频繁了|发得太频繁了?)' + end, text) ||
    matches(prefix + allow + less + '(?:些|点|用)?' + sticker + end, text) ||
    matches(
      prefix +
        sticker +
        '(?:我)?(?:可以(?:发|用)?|能发|也行|没问题)?(?:但是|不过|但)?(?:请|你)?(?:以后)?' +
        less +
        end,
      text,
    ) ||
    matches(prefix + '(?:别老|别总|不要总|不要老)' + send + sticker + end, text) ||
    matches(prefix + sticker + '(?:发得太多|太多了|太频繁了)(?:以后)?' + less + end, text) ||
    matches(prefix + '(?:可以|能)' + send + sticker + '(?:了)?(?:但是|不过|但)' + less + end, text)
  )
    return 'low';
  if (
    matches(prefix + allow + more + sticker + end, text) ||
    matches(prefix + sticker + allow + more + end, text) ||
    matches(
      '^(?:我)?(?:现在)?(?:很|特别|非常|超)?喜欢(?:你(?:给我)?发的?)?' +
        sticker +
        '(?:(?:以后)?(?:可以|请)?' +
        more +
        ')?' +
        end,
      text,
    )
  )
    return 'high';
  if (
    matches(
      prefix + '(?:恢复|改回|调回)(?:正常|普通)(?:的)?' + sticker + '(?:频率)?' + end,
      text,
    ) ||
    matches(
      prefix + sticker + '(?:的)?(?:频率)?(?:恢复|改回|调回|按|用)?(?:正常|普通)(?:频率|发)?' + end,
      text,
    ) ||
    matches(prefix + '(?:可以(?:继续|重新)?|恢复)' + send + sticker + end, text) ||
    matches(prefix + sticker + '(?:可以|恢复)(?:继续|重新)?(?:发|用)' + end, text)
  )
    return 'normal';
  return undefined;
}

/** A short-lived request affects this reply only. */
export function skipStickerThisTurn(raw: string) {
  return /^(?:请|你)?(?:这次|这回|这一条|这一轮|今天|暂时|这次先)(?:先)?(?:不要|别|不用)(?:再)?(?:给我)?(?:发|用)(?:表情包|贴图|表情贴纸)[了吧。！!]?$/u.test(
    raw.normalize('NFKC').trim(),
  );
}
