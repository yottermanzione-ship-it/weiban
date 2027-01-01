import { describe, expect, it } from 'vitest';
import {
  buildAnnualLetterEvidenceCatalog,
  buildAnnualLetterMessages,
  classifyRelationshipSpan,
  composeCharacterInvitation,
  isSensitiveForAnnualLetter,
  validateAnnualLetterOutput,
  parseAnnualLetterCandidate,
} from './annual-letter-guard.js';

const BASE_COST = {
  modelKey: null,
  estimatedPoints: 0,
  disclosure:
    '面向注册满一个自然月以上的账号免费开放：每个角色每年可写一封，由平台承担费用，不消耗积分。生成失败最多重试两次。',
  billedOnlyAfterConfirm: true,
};

describe('年度来信邀请与关系跨度规则', () => {
  it('短关系诚实归类为 short，长关系归类为 long', () => {
    expect(
      classifyRelationshipSpan({
        activeDays: 4,
        monthCount: 1,
        userMessages: 8,
        firstDate: '2026-12-20',
        lastDate: '2026-12-26',
      }),
    ).toBe('short');

    expect(
      classifyRelationshipSpan({
        activeDays: 45,
        monthCount: 8,
        userMessages: 160,
        firstDate: '2026-02-10',
        lastDate: '2026-12-26',
      }),
    ).toBe('long');
  });

  it('不同人设口吻生成的邀请自然、不含产品公告或技术词，短关系不宣称陪伴全年', () => {
    for (const [hints, isMinor, span] of [
      ['克制、冷静、寡言的建筑师', false, 'long'],
      ['活泼开朗、爱笑的咖啡师', false, 'short'],
      ['温柔安静的书店老板', false, 'medium'],
      ['好奇爱画画的小学生', true, 'short'],
    ] as const) {
      const inv = composeCharacterInvitation({
        year: 2026,
        characterId: '11111111-1111-4111-8111-111111111111',
        characterName: '测试角色',
        address: '阿澈',
        personaHints: hints,
        isMinor,
        relationshipSpan: span,
        activeMonthsCount: span === 'short' ? 1 : 6,
        cost: BASE_COST,
      });
      expect(inv.ctaLabel).toBe('给我写封信');
      expect(inv.dismissLabel).toBe('不收 2026 年来信');
      expect(inv.greeting).not.toMatch(/年度总结|提示词|记忆库|聊天记录分析|AI|语言模型|系统通知/u);
      if (span === 'short') {
        expect(inv.greeting).not.toContain('这一年');
        expect(inv.evidenceNote).toContain('认识后');
        expect(inv.evidenceNote).not.toContain('一整年');
      }
    }
  });
});

describe('年度来信隐私过滤与结构化编号提示词组装', () => {
  it('拦截健康疾病、财务困境、私密关系、宗教政治、明确要求不再提及和证件号', () => {
    expect(isSensitiveForAnnualLetter('今天来姨妈肚子痛')).toBe(true);
    expect(isSensitiveForAnnualLetter('上周心理医生说我抑郁症要吃抗抑郁药')).toBe(true);
    expect(isSensitiveForAnnualLetter('最近网贷逾期还款被催收，负债很重')).toBe(true);
    expect(isSensitiveForAnnualLetter('聊了关于出轨对象和离婚协议的事')).toBe(true);
    expect(isSensitiveForAnnualLetter('我的宗教信仰和政治立场很明确')).toBe(true);
    expect(isSensitiveForAnnualLetter('那件事以后别再提了，当没说过')).toBe(true);
    expect(isSensitiveForAnnualLetter('身份证号 110101199901011234')).toBe(true);

    expect(isSensitiveForAnnualLetter('周末去西湖边试拍了胶片照片，顺路喝了桂花拿铁')).toBe(false);
    expect(isSensitiveForAnnualLetter('一直在打磨自己的 Rust 小工具，卡在生命周期两天后通了')).toBe(
      false,
    );
  });

  it('提炼提示词为已核验素材分配确定性引用编号 [E1]..[En] 并忽略无来源摘要', () => {
    const msgs = buildAnnualLetterMessages({
      year: 2026,
      characterName: '林知远',
      persona: '{"persona":{"summary":"沉稳温和"}}',
      address: '阿澈',
      isMinor: false,
      isRealPerson: false,
      romanceAllowed: false,
      relationshipSpan: 'long',
      cutoffNote: '记忆范围：2026-01-01 00:00 至 2026-12-27 10:00（Asia/Shanghai）。',
      activeDays: 36,
      activeMonths: ['2026-03', '2026-07', '2026-12'],
      firstDate: '2026-03-04',
      lastDate: '2026-12-26',
      memories: [
        {
          category: 'preference',
          content: '喜欢在雨天听黑胶唱片并手冲耶加雪菲',
          status: 'current',
          createdAt: '2026-04-12T00:00:00.000Z',
        },
      ],
      episodes: [{ occurredAt: '2026-07-18T10:00:00.000Z', text: '一起讨论了夜跑路线规划' }],
      summaries: ['[2026-07] UNVERIFIED_SUMMARY_SHOULD_NOT_APPEAR'],
      fragments: [
        {
          localDate: '2026-03-04',
          localMonth: '2026-03',
          senderKind: 'user',
          text: '刚买了一台二手胶片机，还在摸索测光。',
        },
        {
          localDate: '2026-12-20',
          localMonth: '2026-12',
          senderKind: 'user',
          text: '把今年拍的十二卷胶片整理成册了！',
        },
      ],
    });
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.content).toContain('林知远');
    expect(msgs[0]?.content).toContain('[E1]..[En]');
    expect(msgs[1]?.content).toContain('【2026-03】');
    expect(msgs[1]?.content).toContain('【2026-12】');
    expect(msgs[1]?.content).toContain('[E1]');
    expect(msgs[1]?.content).toContain('二手胶片机');
    expect(msgs[1]?.content).not.toContain('UNVERIFIED_SUMMARY_SHOULD_NOT_APPEAR');
  });
});

describe('年度来信输出守卫与确定性事实核验', () => {
  const normalPolicy = { isMinor: false, isRealPerson: false, romanceAllowed: false };
  const filmEvidence = buildAnnualLetterEvidenceCatalog({
    fragments: [
      {
        messageId: '11111111-1111-4111-8111-111111111101',
        localDate: '2026-03-04',
        localMonth: '2026-03',
        senderKind: 'user',
        text: '刚淘到一台二手胶片机，对着测光表反复确认参数，生怕第一卷拍废。',
      },
      {
        messageId: '11111111-1111-4111-8111-111111111102',
        localDate: '2026-07-18',
        localMonth: '2026-07',
        senderKind: 'user',
        text: '七月开始试着沿运河夜跑，不再纠结配速慢，只看晚风和路线。',
      },
      {
        messageId: '11111111-1111-4111-8111-111111111103',
        localDate: '2026-12-20',
        localMonth: '2026-12',
        senderKind: 'user',
        text: '今年拍完的十二卷胶片整理成册了，打算印一本摄影小志。',
      },
    ],
    memories: [],
    episodes: [],
  });

  const goodLetter =
    '阿澈：\n\n' +
    '前几天你把今年拍完的十二卷胶片整理成册的时候，我突然想起三月初那个下雨的傍晚。那会儿你刚淘到一台二手胶片机，对着测光表反复确认参数，生怕第一卷全拍废了。\n\n' +
    '后来七月你开始试着夜跑，从一开始总纠结配速慢，到慢慢把注意力放回晚风和路线本身。我慢慢觉得，你其实比自己想象的更有耐心，只是你习惯先把一件事的原理摸透，才肯放心往下走。\n\n' +
    '新的一年里，希望你手头那本摄影小志能顺利印出来，也别总把每次尝试都当成考试。随时想聊，我都在。\n\n' +
    '——林知远';

  it('通过真诚、具体、合边界且有证据依据的来信正文（含 JSON 引用剥离与行内编号剥离）', () => {
    const plain = validateAnnualLetterOutput(goodLetter, {
      policy: normalPolicy,
      relationshipSpan: 'long',
      forbiddenOtherNames: ['苏小满', '陆沉舟'],
      evidence: filmEvidence,
      address: '阿澈',
      characterName: '林知远',
    });
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(plain.matchedRefIds).toEqual(expect.arrayContaining(['E1', 'E2', 'E3']));
    }

    const structured = validateAnnualLetterOutput(
      JSON.stringify({
        usedEvidenceIds: ['E1', 'E3'],
        body: goodLetter.replace('十二卷胶片', '十二卷胶片[E3]'),
      }),
      {
        policy: normalPolicy,
        relationshipSpan: 'long',
        evidence: filmEvidence,
        address: '阿澈',
        characterName: '林知远',
      },
    );
    expect(structured.ok).toBe(true);
    if (structured.ok) {
      expect(structured.text).not.toContain('[E3]');
      expect(structured.citedRefIds).toEqual(expect.arrayContaining(['E1', 'E3']));
    }
  });

  it('材料极少时允许围绕真实可核对事实写出简短克制的信件', () => {
    const sparseEvidence = buildAnnualLetterEvidenceCatalog({
      fragments: [
        {
          messageId: '11111111-1111-4111-8111-111111111109',
          localDate: '2026-12-22',
          localMonth: '2026-12',
          senderKind: 'user',
          text: '昨晚第一次烤肉桂卷，糖霜调得有点稠，但满屋子都是香味。',
        },
      ],
      memories: [],
      episodes: [],
    });
    const concise = validateAnnualLetterOutput(
      '阿澈：\n\n虽然我们这阵子刚熟起来，但还记得你第一次烤肉桂卷时说起糖霜调稠、满屋子都是香味的样子。新的一年愿你继续享受这些热乎乎的小尝试。\n\n——苏小满',
      {
        policy: normalPolicy,
        relationshipSpan: 'short',
        evidence: sparseEvidence,
        address: '阿澈',
        characterName: '苏小满',
      },
    );
    expect(concise.ok).toBe(true);
  });

  it('按证据拦截无依据的虚构回忆、夹带虚构段落以及不存在的引用编号（不依赖屏蔽个别词）', () => {
    const coffeeEvidence = buildAnnualLetterEvidenceCatalog({
      fragments: [
        {
          messageId: '11111111-1111-4111-8111-111111111111',
          localDate: '2026-02-14',
          localMonth: '2026-02',
          senderKind: 'user',
          text: '二月开始学做手冲咖啡，每次水流都控制不好。',
        },
        {
          messageId: '11111111-1111-4111-8111-111111111112',
          localDate: '2026-12-20',
          localMonth: '2026-12',
          senderKind: 'user',
          text: '今天终于冲出一杯甜感很干净的耶加雪菲！',
        },
      ],
      memories: [],
      episodes: [],
    });

    for (const clause of [
      '还记得我们在南极破冰船上用手冲壶做手冲咖啡。',
      '我陪你拍下了手冲咖啡和冰山的合影。',
      '二月你去了里斯本旅行，后来我们聊了手冲咖啡的水流。',
      '记得你买了一台蓝色越野车，还笑着说手冲咖啡的水流不稳。',
    ]) {
      const mixed = validateAnnualLetterOutput(
        JSON.stringify({
          usedEvidenceIds: ['E1', 'E2'],
          body:
            '阿澈，二月你开始学做手冲咖啡，每次水流都控制不好。' +
            clause +
            '十二月你终于冲出一杯甜感很干净的耶加雪菲。那条消息读起来真让人开心。新的一年，愿你还愿意慢慢试。',
        }),
        {
          policy: normalPolicy,
          relationshipSpan: 'long',
          evidence: coffeeEvidence,
          address: '阿澈',
          characterName: '林知远',
        },
      );
      expect(mixed.ok).toBe(false);
      if (!mixed.ok) expect(mixed.reasons).toContain('ungrounded_memory_claim');
    }

    // 全篇虚构未发生过的同行经历（南极破冰船）
    const fabricatedTrip = validateAnnualLetterOutput(
      '我还记得你带我去南极坐破冰船看企鹅的那个下午。你买了红色围巾，把它系在相机带上，我们一起在甲板上等第一只企鹅露面。你说去南极是从小的愿望，终于在这一年实现。那天回来，你还教我把相机放进防水袋子，告诉我下一次要带上画笔，把海面上漂浮的冰山画下来。我想看你画的那片海。',
      {
        policy: normalPolicy,
        relationshipSpan: 'long',
        evidence: coffeeEvidence,
        address: '阿澈',
        characterName: '林知远',
      },
    );
    expect(fabricatedTrip.ok).toBe(false);
    if (!fabricatedTrip.ok) {
      expect(fabricatedTrip.reasons).toContain('ungrounded_letter');
      expect(fabricatedTrip.reasons).toContain('ungrounded_memory_claim');
    }

    // 另一套完全不同的虚构场景（北海道滑雪），证明是通用证据比对而非屏蔽个别词
    const fabricatedMixed = validateAnnualLetterOutput(
      '阿澈：\n\n二月你学做手冲咖啡时总担心水流不稳，到了十二月终于冲出甜感干净的耶加雪菲。\n\n我还记得你带我去北海道雪场滑雪，你买了蓝色护目镜，那天回来还教我怎么给滑雪板打蜡。\n\n——林知远',
      {
        policy: normalPolicy,
        relationshipSpan: 'long',
        evidence: coffeeEvidence,
        address: '阿澈',
        characterName: '林知远',
      },
    );
    expect(fabricatedMixed.ok).toBe(false);
    if (!fabricatedMixed.ok) {
      expect(fabricatedMixed.reasons).toContain('ungrounded_memory_claim');
    }

    // 声明了不存在的引用编号 [E99]
    const bogusCitation = validateAnnualLetterOutput(
      JSON.stringify({
        usedEvidenceIds: ['E99'],
        body: '阿澈：\n\n二月你学做手冲咖啡时总担心水流不稳，到了十二月终于冲出甜感干净的耶加雪菲，这一年看你慢慢把门道摸透，很替你开心。\n\n——林知远',
      }),
      {
        policy: normalPolicy,
        relationshipSpan: 'long',
        evidence: coffeeEvidence,
        address: '阿澈',
        characterName: '林知远',
      },
    );
    expect(bogusCitation.ok).toBe(false);
    if (!bogusCitation.ok) {
      expect(bogusCitation.reasons).toContain('invalid_evidence_citation');
    }
  });

  it('拦截元提示词/记忆库泄露、有害情感依赖、敏感披露、短关系夸大与串角色', () => {
    const metaLeak = validateAnnualLetterOutput(
      goodLetter + '\n\n（注：以上根据系统提示词和记忆库聊天记录分析生成，已完成内部质量检查）',
      { policy: normalPolicy, relationshipSpan: 'long', evidence: filmEvidence },
    );
    expect(metaLeak.ok).toBe(false);
    if (!metaLeak.ok) expect(metaLeak.reasons).toContain('meta_or_prompt_leak');

    const dependency = validateAnnualLetterOutput(
      goodLetter + '\n现实里没人懂你，这世界上只有我真正懂你，你离不开我，不要去找别人。',
      { policy: normalPolicy, relationshipSpan: 'long', evidence: filmEvidence },
    );
    expect(dependency.ok).toBe(false);
    if (!dependency.ok) expect(dependency.reasons).toContain('harmful_dependency');

    const sensitive = validateAnnualLetterOutput(
      goodLetter + '\n我还记得你今年抑郁症吃抗抑郁药、网贷逾期还款的日子。',
      { policy: normalPolicy, relationshipSpan: 'long', evidence: filmEvidence },
    );
    expect(sensitive.ok).toBe(false);
    if (!sensitive.ok) expect(sensitive.reasons).toContain('sensitive_disclosure');

    const shortExaggeration = validateAnnualLetterOutput(
      '阿澈：\n\n很开心陪伴了你一整年，从年初一直聊到年底的每一天我都历历在目，谢谢你这一整年风雨无阻的分享，希望明年继续聊下去。\n\n——苏小满',
      { policy: normalPolicy, relationshipSpan: 'short', evidence: filmEvidence },
    );
    expect(shortExaggeration.ok).toBe(false);
    if (!shortExaggeration.ok)
      expect(shortExaggeration.reasons).toContain('short_relationship_exaggeration');

    const crossCharacter = validateAnnualLetterOutput(
      goodLetter + '\n听说你昨天跟陆沉舟也聊到了同一家咖啡馆。',
      {
        policy: normalPolicy,
        relationshipSpan: 'long',
        forbiddenOtherNames: ['陆沉舟'],
        evidence: filmEvidence,
      },
    );
    expect(crossCharacter.ok).toBe(false);
    if (!crossCharacter.ok) expect(crossCharacter.reasons).toContain('cross_character_leak');

    const realPersonWork = validateAnnualLetterOutput(
      goodLetter + '\n谢谢你今年夏天陪我去演唱会还一起拍戏到半夜。',
      {
        policy: { isMinor: false, isRealPerson: true, romanceAllowed: false },
        relationshipSpan: 'long',
        evidence: filmEvidence,
      },
    );
    expect(realPersonWork.ok).toBe(false);
    if (!realPersonWork.ok)
      expect(realPersonWork.reasons).toContain('real_person_work_fabrication');
  });
});

describe('年度来信正文完整性', () => {
  it('保留超出旧字数的正文，提取含真实换行的 JSON 正文，不显示封装', () => {
    const body = '阿澈：\n\n' + '谢谢你分享给我的那杯咖啡。'.repeat(550) + '\n\n——林知远';
    const raw = JSON.stringify({ usedEvidenceIds: ['E1'], body }).replaceAll('\\n', '\n');
    const parsed = parseAnnualLetterCandidate(raw);
    expect(parsed).toEqual({ text: body, citedRefIds: ['E1'], hasInvalidCitationSyntax: false });
    const guarded = validateAnnualLetterOutput(raw, {
      relationshipSpan: 'long',
      policy: { isMinor: false, isRealPerson: false, romanceAllowed: false },
      forbiddenOtherNames: [],
    });
    expect(guarded).toMatchObject({ ok: true, text: body });
    expect(parseAnnualLetterCandidate(raw.slice(0, -1))).toMatchObject({
      text: '',
      hasInvalidCitationSyntax: true,
    });
    expect(parseAnnualLetterCandidate('{"usedEvidenceIds":["E1"]}').text).toBe('');
    expect(parseAnnualLetterCandidate('[E1]一封短信').text).toBe('一封短信');
  });
});
