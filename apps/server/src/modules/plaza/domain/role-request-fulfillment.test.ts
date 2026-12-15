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
});
