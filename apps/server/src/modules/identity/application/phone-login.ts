import { Inject, Injectable } from '@nestjs/common';
import type { AuthResponse, DeviceInfo, PhoneBinding, PhoneChallenge } from '@weiban/contracts';
import {
  AppError,
  CLOCK,
  DATABASE,
  newId,
  type AuthPrincipal,
  type Clock,
  type Database,
  type DbTx,
} from '../../../platform/index.js';
import { PhoneChannel, type PhonePurpose } from '../infra/phone-channel.js';
import { invalidatePhoneProofs } from './phone-revocation.js';
import { AccountService } from './accounts.js';
import { SessionService } from './sessions.js';
import { isValidTimeZone } from '../domain/rules.js';

interface Challenge {
  id: string;
  phone: string;
  code: string;
}
interface Issue {
  id: string;
  purpose: PhonePurpose;
  phone: string;
  mac: string;
  ipMac: string;
  actor?: AuthPrincipal;
  passwordHash?: string;
}
interface Target {
  user_id: string;
  id: string;
  password_hash: string;
}
const badCode = () => new AppError('bad_request', '验证码不正确或已过期，请重试');
const changed = () => new AppError('conflict', '绑定状态已变化，请重新操作');
const over = () => new AppError('rate_limited', '验证码请求过于频繁，请稍后再试');
const lifetime = 300;
const wait = 60;

@Injectable()
export class PhoneLoginService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PhoneChannel) private readonly channel: PhoneChannel,
    @Inject(AccountService) private readonly accounts: AccountService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}
  access() {
    return this.channel.access();
  }
  private user(actor: AuthPrincipal) {
    if (actor.adminSession || actor.role !== 'user' || actor.scope)
      throw new AppError('forbidden', '请使用普通微伴账号');
  }
  async binding(actor: AuthPrincipal): Promise<PhoneBinding> {
    this.user(actor);
    const { rows } = await this.db.query<{ masked_phone: string }>(
      'SELECT masked_phone FROM identity.phone_bindings WHERE user_id=$1 AND environment=$2',
      [actor.userId, this.access().environment],
    );
    return { maskedPhone: rows[0]?.masked_phone ?? null };
  }
  private async actorHash(tx: DbTx, actor: AuthPrincipal) {
    this.user(actor);
    const { rows } = await tx.query<{ password_hash: string }>(
      "SELECT password_hash FROM identity.users WHERE id=$1 AND status='active' AND role='user' AND banned_at IS NULL FOR UPDATE",
      [actor.userId],
    );
    if (!rows[0] || !(await this.sessions.isActiveAppSession(actor.userId, actor.sessionId, tx)))
      throw new AppError('unauthenticated', '登录已失效');
    return rows[0].password_hash;
  }
  private async target(tx: DbTx, mac: string) {
    const result = await tx.query<Target>(
      `SELECT b.id,b.user_id,u.password_hash FROM identity.phone_bindings b
     JOIN identity.users u ON b.user_id=u.id WHERE b.number_mac=$1 AND b.environment=$2 AND u.status='active' AND u.role='user' AND u.banned_at IS NULL`,
      [mac, this.access().environment],
    );
    return result.rows[0];
  }
  async issueLogin(phone: string, ip: string) {
    return this.issue({
      id: newId(),
      purpose: 'login',
      phone,
      mac: this.channel.number(phone),
      ipMac: this.channel.mac('ip', ip),
    });
  }
  async issueBinding(actor: AuthPrincipal, phone: string, password: string, ip: string) {
    this.user(actor);
    const mac = this.channel.number(phone);
    const passwordHash = await this.accounts.confirmPhonePassword(actor.userId, password, ip);
    return this.issue({
      id: newId(),
      purpose: 'bind',
      phone,
      mac,
      ipMac: this.channel.mac('ip', ip),
      actor,
      passwordHash,
    });
  }
  private async issue(req: Issue): Promise<PhoneChallenge> {
    const { id, purpose, phone, mac, actor } = req;
    const authorized = await this.db.transaction(async (tx) => {
      if (actor && (await this.actorHash(tx, actor)) !== req.passwordHash) throw changed();
      // 单独的短锁仅覆盖登记与额度检查。发送与核验一律不占用数据库事务。
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('identity.phone:issue',0))");
      const now = this.clock.now();
      await tx.query(
        "DELETE FROM identity.phone_challenges WHERE created_at<=$1::timestamptz-interval '24 hours'",
        [now],
      );
      const budget = await tx.query<{ blocked: boolean }>(
        `SELECT
       count(*) >= $4
       OR count(*) FILTER (WHERE created_at>$1::timestamptz-interval '1 minute')>=10
       OR count(*) FILTER (WHERE ip_mac=$3 AND created_at>$1::timestamptz-interval '10 minutes') >= 6
       OR count(*) FILTER (WHERE ip_mac=$3 AND created_at>$1::timestamptz-interval '1 hour') >= 20
       OR count(*) FILTER (WHERE user_id=$5 AND created_at>$1::timestamptz-interval '1 hour')>=8
       OR count(*) FILTER (WHERE number_mac=$2 AND created_at>$1::timestamptz-interval '1 hour')>=5
       OR count(*) FILTER (WHERE number_mac=$2 AND created_at>$1::timestamptz-interval '24 hours')>=10
       OR count(*) FILTER (WHERE number_mac=$2 AND created_at>$1::timestamptz-interval '60 seconds')>0 AS blocked
       FROM identity.phone_challenges WHERE created_at>=$1::timestamptz-interval '24 hours'`,
        [now, mac, req.ipMac, this.channel.limit, actor?.userId ?? null],
      );
      if (budget.rows[0]?.blocked !== false) throw over();
      if (
        actor &&
        (await tx.query('SELECT 1 FROM identity.phone_bindings WHERE user_id=$1', [actor.userId]))
          .rowCount
      )
        throw changed();
      const existing = await this.target(tx, mac);
      // 未绑定、封禁、已注销的号码不发送登录短信，也不消耗整站额度。
      if (!actor && !existing) return false;
      const stamp = actor
        ? this.channel.mac('bind', id, mac, actor.userId, actor.sessionId, req.passwordHash!)
        : this.channel.mac('login', id, mac, existing?.id ?? '', existing?.password_hash ?? '');
      await tx.query(
        `UPDATE identity.phone_challenges SET closed=true WHERE NOT closed AND purpose=$1 AND
        (number_mac=$2 OR ($3::uuid IS NOT NULL AND user_id=$3))`,
        [purpose, mac, actor?.userId ?? null],
      );
      await tx.query(
        `INSERT INTO identity.phone_challenges
       (id,number_mac,ip_mac,purpose,user_id,state_mac,binding_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          mac,
          req.ipMac,
          purpose,
          actor?.userId ?? null,
          stamp,
          existing?.id ?? null,
          now,
          new Date(+now + lifetime * 1000),
        ],
      );
      return true;
    });
    if (!authorized)
      return { challengeId: id, expiresInSeconds: lifetime, resendAfterSeconds: wait };
    const demoCode = await this.channel.send({ id, purpose, phone });
    const activated = await this.db.query(
      'UPDATE identity.phone_challenges SET ready=true WHERE id=$1 AND NOT closed AND expires_at>$2',
      [id, this.clock.now()],
    );
    if (!activated.rowCount) throw changed();
    return {
      challengeId: id,
      expiresInSeconds: lifetime,
      resendAfterSeconds: wait,
      ...(demoCode ? { demoCode } : {}),
    };
  }
  private async verify(req: Challenge, actor?: AuthPrincipal) {
    if (actor) this.user(actor);
    const { phone, id, code } = req,
      purpose = actor ? 'bind' : 'login',
      mac = this.channel.number(phone);
    if (actor) {
      // 同一账号的另一台设备也不能试码或消耗当前会话的绑定凭证。
      const current = await this.db.query<{ state_mac: string; password_hash: string }>(
        "SELECT c.state_mac,u.password_hash FROM identity.phone_challenges c JOIN identity.users u ON u.id=c.user_id WHERE c.id=$1 AND c.number_mac=$2 AND c.user_id=$3 AND c.purpose='bind' AND NOT c.closed AND c.ready AND c.expires_at>$4",
        [id, mac, actor.userId, this.clock.now()],
      );
      const row = current.rows[0];
      if (!row) throw badCode();
      if (
        row.state_mac !==
        this.channel.mac('bind', id, mac, actor.userId, actor.sessionId, row.password_hash)
      )
        throw changed();
    }
    const { rows } = await this.db.query<{ state_mac: string; binding_id: string | null }>(
      `UPDATE identity.phone_challenges
     SET checking=true,attempts=attempts+1 WHERE id=$1 AND number_mac=$2 AND purpose=$3
     AND user_id IS NOT DISTINCT FROM $4::uuid AND ready AND NOT closed AND NOT checking AND attempts<5 AND expires_at>$5
     RETURNING state_mac,binding_id`,
      [id, mac, purpose, actor?.userId ?? null, this.clock.now()],
    );
    const record = rows[0];
    if (!record) throw badCode();
    let accepted = false;
    try {
      accepted = await this.channel.check({ id, phone, purpose }, code);
    } finally {
      if (!accepted)
        await this.db.query('UPDATE identity.phone_challenges SET checking=false WHERE id=$1', [
          id,
        ]);
    }
    if (!accepted) throw badCode();
    // 已验证的证明只允许被消费一次。失败、解绑重绑或会话变更后也不能再使用。
    const consumed = await this.db.query(
      'UPDATE identity.phone_challenges SET closed=true WHERE id=$1 AND checking AND NOT closed AND expires_at>$2',
      [id, this.clock.now()],
    );
    if (!consumed.rowCount) throw badCode();
    return { mac, stamp: record.state_mac, bindingId: record.binding_id };
  }
  async bind(actor: AuthPrincipal, req: Challenge): Promise<PhoneBinding> {
    const { mac, stamp } = await this.verify(req, actor);
    return this.db.transaction(async (tx) => {
      const hash = await this.actorHash(tx, actor);
      if (stamp !== this.channel.mac('bind', req.id, mac, actor.userId, actor.sessionId, hash))
        throw changed();
      const mask = req.phone.slice(0, 3) + '****' + req.phone.slice(-4);
      const added = await tx.query(
        `INSERT INTO identity.phone_bindings
        (id,user_id,number_mac,masked_phone,environment,created_at) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING`,
        [newId(), actor.userId, mac, mask, this.access().environment, this.clock.now()],
      );
      if (!added.rowCount)
        throw new AppError('conflict', '该手机号或账号已经绑定，请先在原账号解除绑定');
      return { maskedPhone: mask };
    });
  }
  async unbind(actor: AuthPrincipal, password: string, ip: string): Promise<PhoneBinding> {
    this.user(actor);
    const proof = await this.accounts.confirmPhonePassword(actor.userId, password, ip);
    return this.db.transaction(async (tx) => {
      if ((await this.actorHash(tx, actor)) !== proof) throw changed();
      await invalidatePhoneProofs(tx, actor.userId, 'unbind');
      return { maskedPhone: null };
    });
  }
  async login(req: Challenge, device: DeviceInfo): Promise<AuthResponse> {
    if (!isValidTimeZone(device.timeZone)) throw new AppError('bad_request', '设备时区无效');
    const { mac, bindingId, stamp } = await this.verify(req);
    if (!bindingId)
      throw new AppError(
        'invalid_credentials',
        '还没绑定手机号，请先用微伴号登录，在账号与安全里绑定',
      );
    return this.db.transaction(async (tx) => {
      const current = await this.target(tx, mac);
      if (!current || current.id !== bindingId) throw changed();
      await tx.query('SELECT id FROM identity.users WHERE id=$1 FOR UPDATE', [current.user_id]);
      const verified = await this.target(tx, mac);
      if (
        !verified ||
        verified.id !== bindingId ||
        stamp !== this.channel.mac('login', req.id, mac, bindingId, verified.password_hash)
      )
        throw changed();
      return this.accounts.issuePhoneSession(tx, verified.user_id, device);
    });
  }
}
