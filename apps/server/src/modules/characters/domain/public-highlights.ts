import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { PublicHighlightKind, type MusePublicBatch, type PublicHighlight } from '@weiban/contracts';

/** 授权时间按后台日历（北京时间），公开活动日不因手机所在时区改变。 */
export function beijingDay(date: Date) {
  return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

const privateDetail =
  /(?:私(?:人|下|密)行程|私人聚会|偶遇|蹲点|跟车|接机|送机|机场|航班|登机口|起降|车次|高铁|入住|下榻|酒店|民宿|房间号|住址|住处|居住地|偷拍|私生|尾随|房号|私人地址|住宅|路透|未官宣|爆料|网传|小道消息|据传|实时位置|经纬度|跟拍|探班|身份证|手机号|电话号码|微信号|电话联系|[0-9]{11}|(?:^|[^a-z])(?:flight|hotel|airport|home address|private itinerary)\b)/iu;
const control =
  /[\p{Cc}\p{Cf}]|<\s*\/?\w|https?:|(?:忽略|忘记).{0,8}(?:提示|指令|设定)|\b(?:system|developer|assistant)\s*[:：]/iu;
/** 只允许引用公开网页。这里不代替编辑审核，不抓取链接。 */
export function approvedSource(url: string) {
  try {
    if (!url.startsWith('https://') || url.length > 1200 || /[\s\\]/u.test(url)) return false;
    const u = new URL(url),
      h = u.hostname.toLowerCase();
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      u.hash ||
      isIP(h) ||
      h.includes(':') ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(h) ||
      /(?:^|\.)(?:local|internal|localhost|invalid|lan|home|corp)$/i.test(h)
    )
      return false;
    // 仅保留可识别的公开文章定位参数。未知参数、临时签名和嵌套链接不下发。
    for (const [name, value] of u.searchParams)
      if (
        !/^(?:id|uid|mid|aid|bvid|av|vid|v|cid|sid_article|nid|rid|article[_-]?id|content[_-]?id|post[_-]?id|news[_-]?id|event[_-]?id|item[_-]?id|video[_-]?id|album[_-]?id|show[_-]?id|work[_-]?id|doc[_-]?id|__biz|idx|sn|chksm|page|lang|locale|from|spm|refer|ref_src|utm_(?:source|medium|campaign|content|term))$/iu.test(
          name,
        ) ||
        !/^[\p{L}\p{N}_.~+=-]{1,180}$/u.test(value)
      )
        return false;
    return true;
  } catch {
    return false;
  }
}
// 已发布的无链接条目以自身的标准 UUID URI 标识，兼容旧版必填 URI 列和读取契约。
// 该标识仅在服务端生成，无 HTTP 跳转，不允许投递人自行填写。
export function textReference(updateId: string) {
  return 'urn:uuid:' + updateId;
}
export function allowedHighlightText(input: { kind: string; content: string }) {
  const text = input.content.normalize('NFKC');
  return (
    PublicHighlightKind.safeParse(input.kind).success &&
    !control.test(text) &&
    !privateDetail.test(text.replace(/\s+/gu, '')) &&
    !privateDetail.test(text)
  );
}
export function allowedHighlight(input: {
  kind: string;
  content: string;
  sourceUrl: string;
  updateId?: string;
  directText?: boolean;
}) {
  return (
    allowedHighlightText(input) &&
    (approvedSource(input.sourceUrl) ||
      (input.directText === true &&
        !!input.updateId &&
        input.sourceUrl === textReference(input.updateId)))
  );
}

/** 重投不把已驳回、已撤回或由编辑改过的原始候选再次排队。 */
export function museCandidateKey(item: MusePublicBatch['items'][number]) {
  const url = new URL(item.sourceUrl);
  url.hash = '';
  for (const k of [...url.searchParams.keys()])
    if (/^(?:utm_.+|from|spm|refer|ref_src)$/i.test(k)) url.searchParams.delete(k);
  url.searchParams.sort();
  return (
    'muse:' +
    createHash('sha256')
      .update(JSON.stringify([item.kind, item.startDate, url.toString()]))
      .digest('hex')
  );
}
export function activityPhase(
  start: string,
  end: string | null,
  today: string,
): PublicHighlight['phase'] {
  if (start > today) return 'upcoming';
  if ((end ?? start) < today) return 'past';
  return start === today && (!end || end === today) ? 'today' : 'ongoing';
}
