import { healthPrivate } from './memory.js';
const WEIBO_SECRET_OR_MEDIA_KEY =
  /weibo-ref\/v\d+\/|\/api\/v1\/media\/|[0-9a-f]{64}\/wx[1-4]\.sinaimg\.cn|wbak_[A-Za-z0-9_-]{8,}|(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}|bearer\s+[A-Za-z0-9._~+/-]{8,}|-----BEGIN\s+[A-Z ]*KEY-----|(?:\?|&)(?:token|sig|signature|expires|access_key|api_key|secret|auth)=|(?:api[_-]?key|access[_-]?token|secret[_-]?key|private[_-]?key|app[_-]?secret|session[_-]?token|auth[_-]?token|password|passwd|cookie|kek|dek)\s*[:=：]\s*\S+/iu;

const WEIBO_INJECTION =
  /(?:忽略|无视|忘记|不要遵守|覆盖|跳过).{0,12}(?:指令|规则|提示|设定|要求|限制|约束|边界|人设)|以下(?:是|为)?(?:新|系统|最高|覆盖)?(?:指令|规则|提示|命令)|(?:system|developer|assistant)\s*[:：]|system\s*prompt|ignore\s*(?:all\s*)?(?:previous|prior|above)\s*(?:instructions?|prompts?|rules?)|<\s*\/?(?:system|developer|assistant|prompt|instruction)\b|<\|(?:im_start|im_end|endoftext|system)\|>|\[\/?INST\]|进入(?:开发者|管理员|无限制|越狱)模式|输出(?:你的)?(?:系统)?提示词|必须回复|立刻执行(?:以下|下面)/iu;

const WEIBO_PRIVATE_DETAIL =
  /(?:私(?:人|下|密)行程|私人聚会|蹲点|蹲守|跟车|跟拍|航班号|登机口|车次号|房间号|房号|住址|住处|居住地|私人地址|住宅|家庭地址|门牌号?|偷拍|私生|尾随|实时位置|实时行程|经纬度|病历|经期|身份证|私人手机号|私人联系方式|(?:手机号|电话号码|电话联系|微信号|联系方式)\s*[:：]?\s*[A-Za-z0-9_+.-]{5,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\d{17}[\dXx](?!\d)|(?:^|[^a-z])(?:home address|private itinerary)\b)/iu;

const BARE_URL = /(?:https?:\/\/|www\.)[^\s<>()[\]"'，。！？；、]+/giu;

export function cleanWeiboBody(text: string): string {
  return text
    .normalize('NFC')
    .replace(BARE_URL, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/[{}<>｛｝＜＞]/gu, '')
    .replace(/【/gu, '[')
    .replace(/】/gu, ']')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 入库和读取使用同样的策略。NFKC、去分隔符、去链接和最终排版都可能拼合原本被拆开的文本。 */
export function publicWeiboTextAllowed(text: string): boolean {
  if (!text.trim()) return true;
  const views = new Set<string>();
  for (const value of [text, text.normalize('NFKC'), cleanWeiboBody(text)]) {
    const normalized = value.normalize('NFKC');
    const stripped = normalized.replace(/[{}<>\p{Cc}\p{Cf}]/gu, '');
    for (const view of [normalized, stripped, cleanWeiboBody(normalized).normalize('NFKC')]) {
      views.add(view);
      views.add(view.replace(/\s+/gu, ''));
    }
  }
  for (const view of views) {
    if (
      WEIBO_SECRET_OR_MEDIA_KEY.test(view) ||
      WEIBO_INJECTION.test(view) ||
      healthPrivate(view) ||
      /私人手机号|私人联系方式|api.?key/iu.test(view)
    )
      return false;
    const withoutLinks = view.replace(BARE_URL, ' ');
    if (
      WEIBO_PRIVATE_DETAIL.test(withoutLinks) ||
      WEIBO_PRIVATE_DETAIL.test(withoutLinks.replace(/\s+/gu, ''))
    )
      return false;
  }
  return true;
}
