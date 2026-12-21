import { AdminCatalogEntryWrite } from '@weiban/contracts';
import abliteration from './abliteration.svg?inline';
import alibaba from './alibabacloud.svg?inline';
import anthropic from './anthropic.svg?inline';
import baidu from './baidu.svg?inline';
import bytedance from './bytedance.svg?inline';
import deepseek from './deepseek.svg?inline';
import google from './google.svg?inline';
import hunyuan from './hunyuan.svg?inline';
import meta from './meta.svg?inline';
import minimax from './minimax.svg?inline';
import mistral from './mistral.svg?inline';
import moonshot from './moonshot.svg?inline';
import openai from './openai.svg?inline';
import openrouter from './openrouter.svg?inline';
import qwen from './qwen.svg?inline';
import siliconflow from './siliconflow.png?inline';
import typesafe from './typesafe.png?inline';
import weiban from '../weiban-admin.png';
import xai from './xai.svg?inline';
import xiaomi from './xiaomi.png?inline';
import zhipu from './zhipu.svg?inline';

// 厂商和模型名称来自业务数据。只选择随管理端构建的本地图标，不把字段拼接为图片地址。
const brands = {
  abliteration: [
    abliteration,
    'Abliteration',
    'abliteration.ai',
    'abliteration-ai',
    '无审查模型',
    '无审查',
  ],
  alibaba: [alibaba, 'Alibaba Cloud', 'Alibaba', '阿里', '阿里云', '阿里巴巴', 'Aliyun', '百炼'],
  anthropic: [anthropic, 'Anthropic', 'Claude'],
  baidu: [baidu, 'Baidu', '百度', '文心'],
  bytedance: [bytedance, 'ByteDance', '字节跳动', '豆包', 'Doubao', '火山引擎'],
  deepseek: [deepseek, 'DeepSeek', '深度求索'],
  google: [google, 'Google', 'Google AI', 'Google DeepMind', '谷歌', 'Gemini'],
  hunyuan: [hunyuan, 'Tencent Hunyuan', '腾讯混元', '混元', 'Hunyuan', 'Tencent', '腾讯'],
  meta: [meta, 'Meta', 'Meta AI', 'meta-llama'],
  minimax: [minimax, 'MiniMax', '稀宇科技', '海螺'],
  mistral: [mistral, 'Mistral AI', 'Mistral'],
  moonshot: [moonshot, 'Moonshot AI', 'Moonshot', 'Kimi', '月之暗面'],
  openai: [openai, 'OpenAI', 'ChatGPT'],
  openrouter: [openrouter, 'OpenRouter'],
  qwen: [qwen, 'Qwen', '通义千问', '千问', '通义'],
  siliconflow: [siliconflow, 'SiliconFlow', '硅基流动', 'SiliconCloud'],
  typesafe: [typesafe, 'TypeSafe AI', 'TypeSafe', 'Jev'],
  weiban: [weiban, 'Weiban', '微伴'],
  xai: [xai, 'xAI', 'x.ai', 'Grok'],
  xiaomi: [xiaomi, 'Xiaomi', '小米', 'MiMo', 'Xiaomi MiMo', '小米 MiMo'],
  zhipu: [zhipu, 'Zhipu AI', '智谱 AI', '智谱', '智谱清言', 'Zhipu', 'Z.ai', 'GLM'],
} as const;
type Brand = keyof typeof brands;
const normalize = (v: unknown) =>
  typeof v === 'string' ? v.normalize('NFKC').trim().toLowerCase() : '';
const vendorKey = (v: unknown) => normalize(v).replace(/[\s_-]+/g, '');
const aliases = new Map<string, Brand>();
for (const brand of Object.keys(brands) as Brand[]) {
  for (const name of brands[brand].slice(1)) aliases.set(vendorKey(name), brand);
}

// 榜单和选择器没有厂商字段。只认有边界的命名空间或明确的型号族。
const families: [RegExp, Brand][] = [
  [/^(?:gpt|chatgpt|o[134]|dall-e|whisper|sora)(?:[.-]|$)/, 'openai'],
  [/^(?:gemini|gemma|imagen|veo)(?:[.-]|$)/, 'google'],
  [/^claude(?:[.-]|$)/, 'anthropic'],
  [/^deepseek(?:[.-]|$)/, 'deepseek'],
  [/^qwen(?:\d|[.-]|$)/, 'qwen'],
  [/^mimo(?:[.-]|$)/, 'xiaomi'],
  [/^grok(?:[.-]|$)/, 'xai'],
  [/^kimi(?:[.-]|$)/, 'moonshot'],
  [/^minimax(?:[.-]|$)/, 'minimax'],
  [/^glm(?:[.-]|$)/, 'zhipu'],
  [/^jev(?:[.-]|$)/, 'typesafe'],
  [/^doubao(?:[.-]|$)/, 'bytedance'],
  [/^hunyuan(?:[.-]|$)/, 'hunyuan'],
];

function identify(vendor: unknown, key: unknown, upstream: unknown): Brand | undefined {
  const id = normalize(key);
  const model = id.slice(id.lastIndexOf('/') + 1);
  // 老目录曾把 abliterated-model 挂在其他厂商的键下。私密场景本身不代表厂商。
  if (
    [model, normalize(upstream).split('/').at(-1) ?? ''].some((s) =>
      /^abliterated-model(?:$|[-.:])/.test(s),
    ) ||
    /^(?:abliteration-ai|abliteration|abliteration\.ai)\//.test(id)
  )
    return 'abliteration';
  const explicit = normalize(vendor);
  if (explicit) return aliases.get(vendorKey(explicit));
  if (id === 'voice/cascade-call') return 'weiban';
  if (id.includes('/')) {
    const direct = aliases.get(vendorKey(id.split('/')[0]));
    if (direct) return direct;
  }
  return families.find(([re]) => re.test(model.replace(/\s+/g, '-')))?.[1];
}

export const vendorNames = Object.values(brands).map(([, name]) => name);
export function canonicalVendor(value: string) {
  const known = aliases.get(vendorKey(value));
  return known ? brands[known][1] : value.trim();
}

// 老目录允许中文名称。用于新建的选项应通过写入契约，未知别名不能凭型号猜另一家。
export function writableVendor(value: string) {
  const direct = AdminCatalogEntryWrite.shape.vendorName.safeParse(value);
  if (direct.success) return direct.data;
  return AdminCatalogEntryWrite.shape.vendorName.safeParse(canonicalVendor(value)).data ?? '';
}

export function writableDisplayName(value: string) {
  return AdminCatalogEntryWrite.shape.displayName.safeParse(value).data ?? '';
}

export function inferModel(raw: string, vendor = '') {
  const value = raw.trim();
  const name = value.split('/').at(-1)?.trim() || '';
  const brand = identify(vendor, value, value);
  const provider = vendor.trim() || (brand ? brands[brand][1] : '');
  const prefix =
    brand === 'typesafe'
      ? 'jev'
      : brand === 'abliteration'
        ? 'abliteration-ai'
        : brand === 'alibaba'
          ? 'qwen'
          : brand || vendorKey(provider);
  const key =
    /^[a-z0-9][a-z0-9._-]{0,47}$/.test(prefix) && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(name)
      ? prefix + '/' + name
      : '';
  return { vendorName: provider, modelKey: key, displayName: writableDisplayName(name) };
}

export function modelBrand(row: {
  vendorName?: unknown;
  modelKey?: unknown;
  upstreamModelId?: unknown;
}) {
  const id = identify(row.vendorName, row.modelKey, row.upstreamModelId);
  if (!id) return null;
  const [src, name] = brands[id];
  return { id, src, name };
}
