import type { MemoryEntry } from '@weiban/contracts';

// This is a view of old machine-written text. A nickname is a literal string,
// never a replacement template. Do not edit direct quotes or other people's roles.
const labels =
  /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|‘[^’]*’|《[^》]*》|\{\{\s*(?:user|userNickname)\s*\}\}|用户/giu;
const compounds =
  /(?:^|[^A-Za-z])(?:新|老|其他|其它|所有|全体|活跃|注册|付费|免费|测试|普通|多个|其他的|这位|那位|一位|别的|很多|一些|其他几位|平台|应用|网站|手机|安卓|产品|服务|微信|微博|会员|每个|每位|各位|真实|目标|潜在|当前|大量|部分|管理|终端|广大|匿名|[0-9]+名)$/u;
const technical =
  /^(?:名|昵称|编号|标识|协议|界面|体验|端|组|数|量|群|隐私|反馈|手册|ID|id|权限|画像|账户|账号|注册|数据|调查|调研|管理|等级|列表|条款|中心|需求|信息|资料页|登录|设置|头像|行为|增长|指南|权益|评论区|密码|研究|活跃度|们)/u;

export function memoryCopy(text: string, nickname?: string | null): string {
  const label = nickname?.trim();
  const name = !label || /^(?:用户|用户\d+|\{\{user\}\})$/iu.test(label) ? '你' : label;
  return text.replace(labels, (match, offset: number) => {
    if (match.startsWith('{{')) return name;
    if (match !== '用户') return match;
    const before = text.slice(Math.max(offset - 16, 0), offset);
    const after = text.slice(offset + match.length);
    if (technical.test(after) || compounds.test(before)) return match;
    return name;
  });
}

export function memoryView(entry: MemoryEntry, nickname?: string | null): MemoryEntry {
  if (entry.createdBy !== 'extracted') return entry;
  const content = memoryCopy(entry.content, nickname);
  return { ...entry, content: content.length > 1000 ? memoryCopy(entry.content, '你') : content };
}
