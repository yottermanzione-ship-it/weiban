import { describe, it, expect } from 'vitest';
import {
  ReceiptMismatch,
  accountMatches,
  verifyTarget,
  verifyBilling,
  membershipQuote,
  equalInput,
} from './verification';
import type { Row } from './ops';

const userId = '1f2ebadb-1b1c-4dbb-b636-327107e26c17';
const orderId = '81b37049-01d9-435c-8be9-775f3f92bf26';
const receipt = {
  id: 'receipt-a',
  channel: 'wechat',
  amountFen: 1600,
  status: 'review',
  orderId: null,
};
const offer = {
  plans: [{ planId: 'month', priceFen: 2150, firstPriceFen: 1910, bonusPoints: 100 }],
  firstPurchaseAvailable: true,
};
const request = { userId, planId: 'month', useFirstPrice: false };
const order = membershipQuote(offer, request);
describe('核对账号与流水', () => {
  it('详情、内嵌用户和账户必须指向同一用户', () => {
    const correct = { userId, user: { userId }, account: { userId } };
    expect(accountMatches(correct, userId)).toBe(true);
    expect(accountMatches({ ...correct, account: undefined }, userId)).toBe(true);
    expect(accountMatches(correct, userId.toUpperCase())).toBe(true);
    for (const wrong of [
      { userId: orderId },
      { user: { userId: orderId } },
      { account: { userId: orderId } },
    ]) {
      expect(accountMatches({ ...correct, ...wrong }, userId)).toBe(false);
      expect(() =>
        verifyTarget('userDetail', { params: { userId } }, { ...correct, ...wrong }),
      ).toThrow(/所选账号/);
      expect(() => verifyTarget('userPage', {}, { items: [{ ...correct, ...wrong }] })).toThrow(
        /所选账号/,
      );
    }
  });
  it('不同订单金额或方案不能作为本次开通凭证', () => {
    expect(() =>
      verifyBilling('createOrder', { body: request }, {}, { order }, order),
    ).not.toThrow();
    for (const change of [
      { userId: orderId },
      { planId: 'year' },
      { priceFen: 1900 },
      { bonusPoints: 0 },
      { firstPurchase: true },
      { listPriceFen: 1000 },
    ]) {
      expect(() =>
        verifyBilling(
          'createOrder',
          { body: request },
          {},
          { order: { ...order, ...change } },
          order,
        ),
      ).toThrow(ReceiptMismatch);
    }
    expect(() =>
      membershipQuote(
        { ...offer, firstPurchaseAvailableByPlan: { month: false } },
        { ...request, useFirstPrice: true },
      ),
    ).toThrow(/首购/);
    expect(membershipQuote(offer, { ...request, useFirstPrice: true })).toMatchObject({
      priceFen: 1910,
    });
  });
  it('核对积分的方向、四位小数与最小记账单位，两种余额均不推算', () => {
    const body = { direction: 'deduct', points: 0.1001 };
    const line = { type: 'admin_deduct', amountMicros: -1001, points: -0.1001 };
    expect(() => verifyTarget('adjustBalance', { body }, line)).not.toThrow();
    for (const v of [{ type: 'admin_grant' }, { points: 0.1001 }, { amountMicros: -1002 }]) {
      expect(() => verifyTarget('adjustBalance', { body }, { ...line, ...v })).toThrow(
        ReceiptMismatch,
      );
    }
  });
  it('待核对的回执不可显示到账，金额、渠道和关联对象不能混用', () => {
    const response = { ...receipt, orderId, status: 'matched' };
    const input = { params: { receiptId: receipt.id }, body: { orderId } };
    expect(() => verifyBilling('matchReceipt', input, receipt, response)).not.toThrow();
    for (const change of [
      { amountFen: 1599 },
      { channel: 'alipay' },
      { id: 'another' },
      { orderId: userId },
      { status: 'review' },
    ]) {
      expect(() =>
        verifyBilling('matchReceipt', input, receipt, { ...response, ...change }),
      ).toThrow(ReceiptMismatch);
    }
    const rejected = { params: { receiptId: receipt.id }, body: { orderId: null } };
    expect(() =>
      verifyBilling('matchReceipt', rejected, receipt, { ...receipt, status: 'ignored' }),
    ).not.toThrow();
    expect(() => verifyBilling('manualReceipt', input, receipt, receipt)).toThrow(/仍待处理/);
  });
  it('候选列表只能包含同额、同渠道、仍需处理且归属明确的订单', () => {
    const ok = { id: orderId, channel: 'wechat', amountFen: 1600, userId, status: 'pending' };
    const check = (o: Row) =>
      verifyTarget(
        'receiptDetails',
        { params: { receiptId: receipt.id } },
        { receipt, candidates: { items: [o] } },
      );
    expect(() => check(ok)).not.toThrow();
    for (const change of [
      { amountFen: 1800 },
      { channel: 'alipay' },
      { userId: null },
      { status: 'paid' },
    ])
      expect(() => check({ ...ok, ...change })).toThrow(/候选订单/);
  });
  it('配置比较忽略对象键顺序，保留空值、布尔、顺序与每个嵌套值差异', () => {
    const p = { open: false, caps: [{ a: 1, b: null }, 2] };
    expect(equalInput(p, { caps: [{ b: null, a: 1 }, 2], open: false })).toBe(true);
    expect(equalInput(p, { caps: [{ a: 1 }, 2], open: false })).toBe(false);
    expect(equalInput(p, { ...p, caps: [2, { a: 1, b: null }] })).toBe(false);
    expect(equalInput(p, { ...p, open: true })).toBe(false);
  });
});
