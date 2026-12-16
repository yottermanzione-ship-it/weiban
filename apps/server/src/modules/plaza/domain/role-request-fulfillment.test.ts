import { readFileSync } from 'node:fs';
import { CharacterCard, type FulfillRoleRequest } from '@weiban/contracts';
import { describe, expect, it } from 'vitest';
import type { RoleRequestRow } from '../infra/db/schema.js';
import { requestedCharacter } from './role-request-fulfillment.js';

const sample = JSON.parse(
  readFileSync(
    new URL('../../../../../../docs/ai/samples/S-01-cheng-che.md', import.meta.url),
    'utf8',
  ).match(/```json\s*([\s\S]*?)```/)![1]!,
);

function submission(): NonNullable<FulfillRoleRequest['character']> {
  return {
    name: '包里的名字',
    aliases: [],
    works: ['包里的作品'],
    tagline: '',
    intro: '',
    tags: [],
    categoryId: 'fictional',
    birthday: null,
    fanName: null,
    classification: {
      basis: 'fictional',
      realPersonKind: null,
      ageSetting: 'adult',
      childAppearance: false,
    },
    fallbackGreetings: ['你好'],
    card: CharacterCard.parse(sample.card),
  };
}

function request(overrides: Partial<RoleRequestRow> = {}): RoleRequestRow {
  return {
    roleName: '申请名字',
    basis: 'original',
    categoryId: 'original',
    sourceWork: '甲、乙',
    ...overrides,
  } as RoleRequestRow;
}

describe('requestedCharacter', () => {
  it('名字用包里干净名，类型、分类和作品用申请单，不再因包内字段不同而报错', () => {
    const result = requestedCharacter(request(), submission());
    expect(result.name).toBe('包里的名字');
    expect(result.categoryId).toBe('original');
    expect(result.works).toEqual(['甲', '乙']);
    expect(result.classification).toMatchObject({ basis: 'original', realPersonKind: null });
  });

  it('头像 mediaId 传入时落进 avatar，不传为空（publish 报 avatar 检查）', () => {
    expect(requestedCharacter(request(), submission()).avatar.imageMediaId).toBeNull();
    expect(
      requestedCharacter(
        request(),
        { ...submission(), avatarUrl: 'https://example.com/a.jpg' },
        'media-1',
      ).avatar.imageMediaId,
    ).toBe('media-1');
  });

  it('虚构角色把申请出处写进卡片出处', () => {
    const result = requestedCharacter(
      request({ basis: 'fictional', sourceWork: '潮汐、图书馆' }),
      submission(),
    );
    expect(result.classification.basis).toBe('fictional');
    expect(result.works).toEqual(['潮汐', '图书馆']);
    expect(result.card.data.profileExtra?.workSource).toBe('潮汐、图书馆');
  });

  it('申请真人但包非真人时直接报 422 拒绝，绝不静默按虚构上架（M5）', () => {
    for (const basis of ['fictional', 'original'] as const) {
      const sub = submission();
      sub.classification = {
        basis,
        realPersonKind: null,
        ageSetting: 'adult',
        childAppearance: false,
      };
      expect(() =>
        requestedCharacter(request({ basis: 'real_person', categoryId: 'celebrity' }), sub),
      ).toThrow(expect.objectContaining({ status: 422 }));
    }
  });

  it('申请非真人但包为真人时直接报 422 拒绝，绝不降级真人硬边界（M5）', () => {
    for (const requestedBasis of ['fictional', 'original'] as const) {
      const sub = submission();
      sub.classification = {
        basis: 'real_person',
        realPersonKind: 'celebrity',
        ageSetting: 'adult',
        childAppearance: false,
      };
      expect(() =>
        requestedCharacter(request({ basis: requestedBasis, categoryId: requestedBasis }), sub),
      ).toThrow(expect.objectContaining({ status: 422 }));
    }
  });

  it('申请未指定类型或与真人包一致时保留包内真人分类与子类', () => {
    const sub = submission();
    sub.classification = {
      basis: 'real_person',
      realPersonKind: 'celebrity',
      ageSetting: 'adult',
      childAppearance: false,
    };
    const matched = requestedCharacter(
      request({ basis: 'real_person', categoryId: 'celebrity' }),
      sub,
    );
    expect(matched.classification).toMatchObject({
      basis: 'real_person',
      realPersonKind: 'celebrity',
    });
    const unspecified = requestedCharacter(request({ basis: null, categoryId: null }), sub);
    expect(unspecified.classification).toMatchObject({
      basis: 'real_person',
      realPersonKind: 'celebrity',
    });
  });
});
