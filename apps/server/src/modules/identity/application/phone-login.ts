import { randomBytes } from 'node:crypto';
import { setTimeout as waitFor } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import type {
  AuthResponse,
  DeviceInfo,
  IdentityPreviewTrialPort,
  PhoneBinding,
  PhoneChallenge,
  Tx,
} from '@weiban/contracts';
import {
  AppError,
  asDbTx,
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
interface LoginBinding {
  userId: string;
  passwordHash: string;
  ticket: string;
}
interface Issue {
  id: string;
  purpose: PhonePurpose;
  phone: string;
  mac: string;
  ipMac: string;
  actor?: AuthPrincipal;
  loginBinding?: LoginBinding;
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
const registered = () => new AppError('conflict', '该手机号已绑定账号，请用手机号登录。');
const lockIssues = (tx: DbTx) =>
  tx.query("SELECT pg_advisory_xact_lock(hashtextextended('identity.phone:issue',0))");
const lifetime = 300;
const wait = 60;

@Injectable()
export class PhoneLoginService implements IdentityPreviewTrialPort {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PhoneChannel) private readonly channel: PhoneChannel,
    @Inject(AccountService) private readonly accounts: AccountService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}
  access() {
    return this.channel.access(this.clock.now());
  }
  // 仅检查真实存在的绑定。登录名、短信请求和已失效的验证凭证都不能授予体验资格。
  async isVerifiedTester(userId: string, tx?: Tx): Promise<boolean> {
    if (!this.channel.previewTrialEnabled) return false;
    const reader = tx ? asDbTx(tx) : this.db;
    const { rows } = await reader.query<{ number_mac: string }>(
      `SELECT b.number_mac FROM identity.users u
       JOIN identity.phone_bindings b ON b.user_id=u.id
       WHERE current_database()='weiban_stage' AND current_user='wb_stage'
         AND u.id=$1 AND u.status='active' AND u.role='user' AND u.banned_at IS NULL
         AND b.environment='test' ${tx ? 'FOR SHARE OF u,b' : ''}`,
      [userId],
    );
    return rows.length === 1 && this.channel.matchesPreviewTester(rows[0]!.number_mac);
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
    if (
      !rows[0] ||
      !(await this.sessions.isActiveAppSession(actor.userId, actor.sessionId, tx, true))
    )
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
  async issuePassword(phone: string, ip: string, actor?: AuthPrincipal) {
    if (actor) this.user(actor);
    return this.issue({
      id: newId(),
      phone,
      purpose: 'reset',
      mac: this.channel.number(phone),
      ipMac: this.channel.mac('ip', ip),
      ...(actor ? { actor } : {}),
    });
  }
  async issueRegistration(phone: string, ip: string) {
    return this.issue({
      id: newId(),
      purpose: 'register',
      phone,
      mac: this.channel.number(phone),
      ipMac: this.channel.mac('ip', ip),
    });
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
  // 验证码只绑定原来的普通账号。ticket 不是会话，库中只保存与密码版本关联的校验值。
  async issueLoginBinding(username: string, password: string, phone: string, ip: string) {
    if (!this.channel.requiresBinding(this.clock.now()))
      throw new AppError('forbidden', '请先登录，再到账号与安全绑定手机号');
    const owner = await this.accounts.verifyLoginForBinding(username, password, ip);
    const ticket = randomBytes(32).toString('hex');
    const proof = await this.issue({
      id: newId(),
      purpose: 'bind',
      phone,
      mac: this.channel.number(phone),
      ipMac: this.channel.mac('ip', ip),
      loginBinding: { ...owner, ticket },
    });
    return { ...proof, ticket };
  }
  private async lockLoginBinding(tx: DbTx, link: LoginBinding) {
    const current = await tx.query(
      "SELECT 1 FROM identity.users WHERE id=$1 AND password_hash=$2 AND role='user' AND status='active' AND banned_at IS NULL FOR UPDATE",
      [link.userId, link.passwordHash],
    );
    if (!current.rowCount || !this.channel.requiresBinding(this.clock.now())) throw changed();
    if (
      (await tx.query('SELECT 1 FROM identity.phone_bindings WHERE user_id=$1', [link.userId]))
        .rowCount
    )
      throw new AppError('conflict', '该账号已绑定手机号，请重新登录');
  }
  private loginStamp(id: string, mac: string, link: LoginBinding) {
    return this.channel.mac('bind-login', id, mac, link.userId, link.passwordHash, link.ticket);
  }
  async bindAndLogin(req: Challenge, ticket: string, device: DeviceInfo) {
    if (!this.channel.requiresBinding(this.clock.now())) throw changed();
    if (!isValidTimeZone(device.timeZone)) throw new AppError('bad_request', '设备时区无效');
    const number = this.channel.number(req.phone);
    const {
      rows: [current],
    } = await this.db.query<{ user_id: string; password_hash: string; state_mac: string }>(
      `SELECT c.user_id,u.password_hash,c.state_mac FROM identity.phone_challenges c
       JOIN identity.users u ON u.id=c.user_id WHERE c.id=$1 AND c.number_mac=$2
        AND c.purpose='bind' AND c.ready AND NOT c.closed AND c.expires_at>$3
        AND u.role='user' AND u.status='active' AND u.banned_at IS NULL`,
      [req.id, number, this.clock.now()],
    );
    if (!current) throw badCode();
    const link = { userId: current.user_id, passwordHash: current.password_hash, ticket };
    if (this.loginStamp(req.id, number, link) !== current.state_mac) throw badCode();
    const { mac, stamp } = await this.verify(req, 'bind', undefined, link);
    return this.db.transaction(async (tx) => {
      await this.lockLoginBinding(tx, link);
      if (this.loginStamp(req.id, mac, link) !== stamp) throw changed();
      await this.attach(tx, req, 'bind', link.userId, mac, stamp);
      return this.accounts.issuePhoneSession(tx, link.userId, device);
    });
  }

  // The public response and its short cooldown depend on the request, never on
  // a lookup result. Unknown numbers consume no SMS units. Use a separate
  // counter so a second endpoint cannot reveal whether delivery was attempted.
  private async publicAttempt(req: Issue) {
    await this.db.transaction(async (tx) => {
      await lockIssues(tx);
      const now = this.clock.now();
      await tx.query(
        "DELETE FROM identity.phone_public_requests WHERE created_at <= $1::timestamptz - interval '1 hour'",
        [now],
      );
      const row = await tx.query<{ limited: boolean }>(
        `SELECT count(*)>=10000 OR count(*) FILTER(WHERE ip_mac=$1)>=20
        OR count(*) FILTER(WHERE ip_mac=$1 AND created_at>$3::timestamptz-interval '10 minutes')>=6
        OR count(*) FILTER(WHERE number_mac=$2)>=5
        OR count(*) FILTER(WHERE number_mac=$2 AND created_at>$3::timestamptz-interval '1 minute')>0
        AS limited FROM identity.phone_public_requests`,
        [req.ipMac, req.mac, now],
      );
      if (row.rows[0]?.limited !== false) throw over();
      await tx.query(
        'INSERT INTO identity.phone_public_requests (number_mac,ip_mac,created_at) VALUES ($1,$2,$3)',
        [req.mac, req.ipMac, now],
      );
    });
  }
  private async issue(req: Issue): Promise<PhoneChallenge> {
    if (req.actor || this.channel.access().mode !== 'aliyun') return this.issueReserved(req);
    await this.publicAttempt(req);
    if (req.purpose === 'register' || req.loginBinding) return this.issueReserved(req);
    // Never await the SMS provider on a public lookup. Requests have already
    // passed the common throttle. The provider call is bounded and cannot retry.
    // Keep the same short response window for both paths, including rejection.
    const delivery = this.issueReserved(req).then(
      () => undefined,
      () => undefined,
    );
    this.pendingDeliveries.add(delivery);
    void delivery.finally(() => this.pendingDeliveries.delete(delivery));
    await waitFor(250);
    return { challengeId: req.id, expiresInSeconds: lifetime, resendAfterSeconds: wait };
  }
  private readonly pendingDeliveries = new Set<Promise<void>>();
  async onModuleDestroy() {
    await Promise.allSettled(this.pendingDeliveries);
  }
  private async issueReserved(req: Issue): Promise<PhoneChallenge> {
    const { id, purpose, phone, mac, actor, loginBinding } = req;
    const requestingUser = actor?.userId ?? loginBinding?.userId ?? null;
    const authorized = await this.db.transaction(async (tx) => {
      if (loginBinding) await this.lockLoginBinding(tx, loginBinding);
      if (actor) {
        const hash = await this.actorHash(tx, actor);
        if (purpose === 'bind' && hash !== req.passwordHash) throw changed();
      }
      // 单独的短锁仅覆盖登记与额度检查。发送与核验一律不占用数据库事务。
      await lockIssues(tx);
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
        [now, mac, req.ipMac, this.channel.limit, requestingUser],
      );
      if (budget.rows[0]?.blocked !== false) throw over();
      if (
        actor &&
        purpose === 'bind' &&
        (await tx.query('SELECT 1 FROM identity.phone_bindings WHERE user_id=$1', [actor.userId]))
          .rowCount
      )
        throw changed();
      const existing =
        purpose === 'login' || purpose === 'reset' ? await this.target(tx, mac) : undefined;
      if (purpose === 'reset' && actor && existing?.user_id !== actor.userId)
        throw new AppError('bad_request', '请填写当前账号已绑定的手机号');
      // 只有显式注册才允许陌生号码收码。注册时先验证本人，不能用发码接口查询注册状态。
      if ((purpose === 'login' || purpose === 'reset') && !existing) return false;
      const bindingId =
        purpose === 'register'
          ? (
              await tx.query<{ id: string }>(
                'SELECT id FROM identity.phone_bindings WHERE number_mac=$1',
                [mac],
              )
            ).rows[0]?.id
          : existing?.id;
      const stamp =
        purpose === 'reset' && existing
          ? this.channel.mac(
              'reset',
              id,
              mac,
              existing.id,
              existing.password_hash,
              actor?.sessionId ?? '',
            )
          : loginBinding
            ? this.loginStamp(id, mac, loginBinding)
            : actor
              ? this.channel.mac('bind', id, mac, actor.userId, actor.sessionId, req.passwordHash!)
              : purpose === 'register'
                ? this.channel.mac('register', id, mac, bindingId ?? '')
                : this.channel.mac(
                    'login',
                    id,
                    mac,
                    existing?.id ?? '',
                    existing?.password_hash ?? '',
                  );
      // 登录和注册共用短信模板。发新码后即使原请求已在等云端核验，旧码也不能再生效。
      await tx.query(
        `UPDATE identity.phone_challenges SET closed=true,ready=false,state_mac=''
        WHERE (purpose=$1 OR (purpose IN ('login','register') AND $1 IN ('login','register')))
         AND (number_mac=$2 OR ($3::uuid IS NOT NULL AND user_id=$3))`,
        [purpose, mac, requestingUser],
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
          requestingUser,
          stamp,
          bindingId ?? null,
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
  private async verify(
    req: Challenge,
    purpose: PhonePurpose,
    actor?: AuthPrincipal,
    loginBinding?: LoginBinding,
  ) {
    if (loginBinding && (purpose !== 'bind' || actor)) throw badCode();
    if (purpose !== 'reset' && (purpose === 'bind') !== !!(actor || loginBinding)) throw badCode();
    if (actor) this.user(actor);
    const { phone, id, code } = req,
      mac = this.channel.number(phone);
    if (actor && purpose === 'reset') {
      await this.db.transaction(async (tx) => {
        const hash = await this.actorHash(tx, actor);
        const target = await this.target(tx, mac);
        if (!target || target.user_id !== actor.userId) throw changed();
        const check = await tx.query(
          "SELECT 1 FROM identity.phone_challenges WHERE id=$1 AND user_id=$2 AND purpose='reset' AND state_mac=$3 AND NOT closed AND ready",
          [id, actor.userId, this.channel.mac('reset', id, mac, target.id, hash, actor.sessionId)],
        );
        if (!check.rowCount) throw badCode();
      });
    }
    if (actor && purpose === 'bind') {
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
     AND ($6::text IS NULL OR state_mac=$6)
     RETURNING state_mac,binding_id`,
      [
        id,
        mac,
        purpose,
        actor?.userId ?? loginBinding?.userId ?? null,
        this.clock.now(),
        loginBinding ? this.loginStamp(id, mac, loginBinding) : null,
      ],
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
  /** 成功验码只代表拥有号码。创建绑定前仍须核对凭证有效期、发码时的绑定与当前归属。 */
  private async attach(
    tx: DbTx,
    req: Challenge,
    purpose: 'register' | 'bind',
    userId: string,
    mac: string,
    stamp: string,
  ) {
    await lockIssues(tx);
    const now = this.clock.now();
    const current = await tx.query(
      `SELECT 1 FROM identity.phone_challenges WHERE id=$1 AND number_mac=$2 AND state_mac=$3
       AND purpose=$4 AND closed AND checking AND ready AND expires_at>$5 FOR UPDATE`,
      [req.id, mac, stamp, purpose, now],
    );
    if (!current.rowCount) throw badCode();
    const mask = req.phone.slice(0, 3) + '****' + req.phone.slice(-4);
    const added = await tx.query(
      `INSERT INTO identity.phone_bindings
       (id,user_id,number_mac,masked_phone,environment,created_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [newId(), userId, mac, mask, this.access().environment, now],
    );
    if (!added.rowCount)
      throw purpose === 'register'
        ? registered()
        : new AppError('conflict', '该手机号或账号已经绑定，请先在原账号解除绑定');
    // 绑定后即使马上解除，也不得恢复办理中或更早的注册/绑定凭证。保留防刷计数。
    await tx.query(
      `UPDATE identity.phone_challenges SET closed=true,ready=false,checking=false,state_mac=''
       WHERE number_mac=$1`,
      [mac],
    );
    return { maskedPhone: mask };
  }

  async register(
    req: Challenge,
    password: string,
    device: DeviceInfo,
    ip: string,
  ): Promise<AuthResponse> {
    if (password.includes(req.phone)) throw new AppError('password_too_weak', '密码不能包含手机号');
    return this.accounts.registerByPhone(password, device, ip, async () => {
      const { mac, stamp, bindingId } = await this.verify(req, 'register');
      if (bindingId) throw registered();
      if (stamp !== this.channel.mac('register', req.id, mac, '')) throw changed();
      return async (tx, userId) => {
        await this.attach(tx, req, 'register', userId, mac, stamp);
      };
    });
  }

  async bind(actor: AuthPrincipal, req: Challenge): Promise<PhoneBinding> {
    const { mac, stamp } = await this.verify(req, 'bind', actor);
    return this.db.transaction(async (tx) => {
      const hash = await this.actorHash(tx, actor);
      if (stamp !== this.channel.mac('bind', req.id, mac, actor.userId, actor.sessionId, hash))
        throw changed();
      return this.attach(tx, req, 'bind', actor.userId, mac, stamp);
    });
  }
  async verifyPassword(req: Challenge, actor?: AuthPrincipal) {
    const { mac, stamp, bindingId } = await this.verify(req, 'reset', actor);
    const ticket = randomBytes(32).toString('hex');
    const validSeconds = 300;
    await this.db.transaction(async (tx) => {
      const target = await this.target(tx, mac);
      if (
        !target ||
        target.id !== bindingId ||
        (actor && target.user_id !== actor.userId) ||
        stamp !==
          this.channel.mac(
            'reset',
            req.id,
            mac,
            target.id,
            target.password_hash,
            actor?.sessionId ?? '',
          )
      )
        throw changed();
      const ticketStamp = this.channel.mac('password-ticket', req.id, stamp, ticket);
      const now = this.clock.now();
      const result = await tx.query(
        `UPDATE identity.phone_challenges SET state_mac=$1,ready=false,checking=false,expires_at=$2
        WHERE id=$3 AND purpose='reset' AND state_mac=$4 AND binding_id=$5 AND ready AND closed AND checking AND expires_at>$6`,
        [ticketStamp, new Date(+now + validSeconds * 1000), req.id, stamp, target.id, now],
      );
      if (!result.rowCount) throw badCode();
    });
    return { ticket, validSeconds };
  }

  async updatePassword(
    body: {
      phone: string;
      challengeId: string;
      ticket: string;
      password: string;
      confirmation: string;
    },
    actor?: AuthPrincipal,
  ) {
    if (actor) this.user(actor);
    if (body.password !== body.confirmation)
      throw new AppError('bad_request', '两次输入的密码不一致');
    if (body.password.includes(body.phone))
      throw new AppError('password_too_weak', '密码不能包含手机号');
    const mac = this.channel.number(body.phone);
    return this.db.transaction(async (tx) => {
      const target = await this.target(tx, mac);
      if (!target || (actor && target.user_id !== actor.userId)) throw badCode();
      // 账号 → 绑定 → 短期证明。先用不可猜测的凭证过滤，再锁定并复核，拒绝并发换绑和重放。
      const proof = this.channel.mac(
        'reset',
        body.challengeId,
        mac,
        target.id,
        target.password_hash,
        actor?.sessionId ?? '',
      );
      const stamp = this.channel.mac('password-ticket', body.challengeId, proof, body.ticket);
      const params = [body.challengeId, mac, stamp, target.id, actor?.userId ?? null];
      const condition = `id=$1 AND number_mac=$2 AND state_mac=$3 AND binding_id=$4 AND user_id IS NOT DISTINCT FROM $5::uuid
        AND purpose='reset' AND closed AND NOT ready AND NOT checking AND expires_at>$6`;
      if (
        !(
          await tx.query('SELECT 1 FROM identity.phone_challenges WHERE ' + condition, [
            ...params,
            this.clock.now(),
          ])
        ).rowCount
      )
        throw badCode();
      if (actor) await this.actorHash(tx, actor);
      else await tx.query('SELECT id FROM identity.users WHERE id=$1 FOR UPDATE', [target.user_id]);
      const current = await this.target(tx, mac);
      if (
        !current ||
        current.id !== target.id ||
        current.user_id !== target.user_id ||
        current.password_hash !== target.password_hash
      )
        throw changed();
      await lockIssues(tx);
      const result = await tx.query(
        "UPDATE identity.phone_challenges SET state_mac='' WHERE " + condition,
        [...params, this.clock.now()],
      );
      if (!result.rowCount) throw badCode();
      await this.accounts.replaceVerifiedPassword(
        tx,
        target.user_id,
        body.password,
        target.password_hash,
      );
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
    const { mac, bindingId, stamp } = await this.verify(req, 'login');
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
