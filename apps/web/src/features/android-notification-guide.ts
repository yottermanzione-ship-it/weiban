export type AndroidBrandKey =
  'xiaomi' | 'huawei' | 'honor' | 'oppo' | 'vivo' | 'samsung' | 'meizu' | 'generic';

export interface NotificationGuideStep {
  key: 'autostart' | 'battery' | 'sound' | 'lockscreen';
  title: string;
  steps: string;
}

export interface AndroidBrandGuide {
  key: AndroidBrandKey;
  label: string;
  shortLabel: string;
  items: readonly NotificationGuideStep[];
}

export const ANDROID_BRAND_GUIDES: readonly AndroidBrandGuide[] = [
  {
    key: 'xiaomi',
    label: '小米 / 红米（MIUI / HyperOS）',
    shortLabel: '小米/红米',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps:
          '系统设置 › 应用设置 › 应用管理 › 微伴 › 开启「自启动」，并打开「其他权限 › 后台弹出界面」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps: '微伴应用信息 › 省电策略 › 选择「无限制」，避免系统在锁屏后暂停后台补收。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '微伴通知管理 › 类别「新消息通知」› 开启允许通知与提示音，确认未开启勿扰且系统通知音量非静音。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知管理 › 开启「锁屏通知」与「悬浮通知」；再到系统「通知与控制中心 › 锁屏通知」确认未选不显示。',
      },
    ],
  },
  {
    key: 'huawei',
    label: '华为（HarmonyOS / EMUI）',
    shortLabel: '华为',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps:
          '系统设置 › 应用和服务 › 应用启动管理 › 找到微伴，关闭「自动管理」，打开「允许自启动」「允许后台活动」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps:
          '系统设置 › 电池 › 关闭省电模式；或在「应用和服务 › 权限管理 / 电池优化」中将微伴设为「不允许优化」。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '系统设置 › 通知和状态栏 › 微伴 › 「新消息通知」› 选择提示铃声，关闭静音通知并调高通知音量。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知设置 › 开启「锁屏通知」与「横幅」；在「通知和状态栏 › 锁屏通知」确认允许显示并可按需开启「通知亮屏提示」。',
      },
    ],
  },
  {
    key: 'honor',
    label: '荣耀（MagicOS）',
    shortLabel: '荣耀',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps:
          '系统设置 › 应用 › 应用启动管理 › 关闭微伴「自动管理」，勾选「允许自启动」与「允许后台活动」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps:
          '系统设置 › 电池 › 电池优化 / 耗电保护 › 将微伴设为「不允许优化」，并避免开启超级省电。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '系统设置 › 通知和状态栏 › 微伴 › 「新消息通知」› 开启响铃与震动，确认铃声音量未调至静音。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知设置 › 打开「锁屏通知」；并在系统「通知和状态栏 › 锁屏通知」确认未隐藏全部通知。',
      },
    ],
  },
  {
    key: 'oppo',
    label: 'OPPO / 一加 / 真我（ColorOS）',
    shortLabel: 'OPPO/一加',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps:
          '系统设置 › 应用 › 应用管理 › 微伴 › 耗电管理 › 打开「允许自启动」与「允许完全后台行为」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps:
          '系统设置 › 电池 › 更多设置 › 耗电异常优化 › 将微伴设为「不优化」，省电模式下避免限制后台。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '微伴通知管理 › 「新消息通知」› 开启铃声与震动，检查系统「声音与振动」中的通知音量。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知管理 › 开启「锁屏通知」和「横幅通知」；到「通知与状态栏 › 锁屏」确认允许锁屏显示与来通知亮屏。',
      },
    ],
  },
  {
    key: 'vivo',
    label: 'vivo / iQOO（OriginOS / FuntouchOS）',
    shortLabel: 'vivo/iQOO',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps:
          'i 管家 › 应用管理 › 权限管理 › 自启动 › 开启微伴（或在系统设置 › 应用与权限 › 权限管理 › 自启动中开启）。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps: '系统设置 › 电池 › 后台耗电管理 › 找到微伴，选择「允许后台高耗电」。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '系统设置 › 通知与状态栏 › 应用通知管理 › 微伴 › 「新消息通知」› 开启提示音与震动，确认未静音。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知管理 › 开启「锁屏通知」与「悬浮通知」；在「通知与状态栏」确认开启「锁屏时显示通知」与「锁屏亮屏提醒」。',
      },
    ],
  },
  {
    key: 'samsung',
    label: '三星（One UI）',
    shortLabel: '三星',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps: '系统设置 › 电池与设备维护 › 电池 › 后台使用限制 › 将微伴加入「永不休眠应用」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps: '系统设置 › 应用程序 › 微伴 › 电池 › 选择「不受限制」。',
      },
      {
        key: 'sound',
        title: '声音',
        steps: '微伴通知 › 通知类别 › 「新消息通知」› 选择「提醒」并指定提示音，调高通知音量。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '微伴通知 › 「新消息通知」› 锁定屏幕设为「显示内容」或「隐藏内容」（勿选不显示）；同时检查系统「锁定屏幕 › 通知」已开启。',
      },
    ],
  },
  {
    key: 'meizu',
    label: '魅族（Flyme）',
    shortLabel: '魅族',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps: '手机管家 › 权限管理 › 后台管理 › 微伴设为「允许后台运行」，并开启「允许自启动」。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps: '系统设置 › 电量管理 › 省电优化 › 将微伴加入不受省电限制的白名单。',
      },
      {
        key: 'sound',
        title: '声音',
        steps: '系统设置 › 通知和状态栏 › 应用通知管理 › 微伴 › 「新消息通知」› 开启声音和震动。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps: '微伴通知管理 › 开启「锁屏通知」与「收到通知时亮屏」，避免被系统隐藏。',
      },
    ],
  },
  {
    key: 'generic',
    label: '其他安卓机型',
    shortLabel: '其他安卓',
    items: [
      {
        key: 'autostart',
        title: '自启动',
        steps: '系统设置 › 应用管理 › 微伴 › 权限 / 后台管理 › 允许应用自启动和后台运行。',
      },
      {
        key: 'battery',
        title: '省电限制',
        steps: '系统设置 › 应用管理 › 微伴 › 电池 › 选择「不受限制」或从电池优化名单中移除。',
      },
      {
        key: 'sound',
        title: '声音',
        steps:
          '系统设置 › 应用通知 › 微伴 › 「新消息通知」› 确认重要性不为静音、已选提示音，且手机通知音量开启。',
      },
      {
        key: 'lockscreen',
        title: '锁屏通知',
        steps:
          '系统设置 › 通知 › 锁屏通知设为允许显示，并在微伴「新消息通知」渠道内确认未隐藏锁屏通知。',
      },
    ],
  },
];

export function findAndroidBrandGuide(key: string | null | undefined): AndroidBrandGuide {
  return ANDROID_BRAND_GUIDES.find((item) => item.key === key) ?? ANDROID_BRAND_GUIDES.at(-1)!;
}
