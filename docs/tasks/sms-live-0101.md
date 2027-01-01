# 正式站自愿开通手机短信

适用于 2027 年 1 月 1 日的正式站增量，基线为 `1a4b067d291eafb150bc7e79b17e35abe0f0b4c2`。沿用 [账号会话](../decisions/ADR-0006-auth-and-secrets.md)、[测试站隔离](../ops/staging.md)及 9.27 中的手机接口。

## 用户体验

- 面向中国大陆手机号。新用户可以注册，已绑定的用户可短信登录或找回密码。已有账号继续支持微伴号和密码登录，登录后可以在账号与安全绑定手机号。手机号注册会建立新账号，不能用来合并老账号。
- 用户亲自点按才发码。正式站不设置强制绑定日期，无自动补发、无未绑定账号的倒计时，不改变管理员、计费、聊天记录、好友或 V1 Free 资格。
- 支持缺少短信配置时沿用原有登录方式。单号码测试环境不允许公开配置。测试号及其免费资格不迁移。

## 凭据与额度

使用独立的正式短信 RAM 用户，仅允许北京生产主机来源和 `dypns:SendSmsVerifyCode`、`dypns:CheckSmsVerifyCode`。不授予控制台登录。阿里云凭据只供网关读取。正式和测试使用不同的凭据、校验方案、限额台账和号码索引。SDK 使用预置签名，登录和注册用模板 100001，绑定用 100004，重置密码用 100003。四种用途的方案名各自带有 `wb-live-` 前缀。服务端 5 分钟内验证，成功后不重复使用。

- [阿里云发码参数](https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-sendsmsverifycode)和[验码参数](https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-checksmsverifycode)的方案名须对应。不自动重试云端请求，不在日志里写入号码、验证码、鉴权信息或供应商原文。
- 单号 60 秒内 1 条、1 小时内 5 条、24 小时内 10 条，单码最多试 5 次。同一 IP 10 分钟 6 次、1 小时 20 次，已登录账号每小时最多 8 次。全站每分钟最多 10 条，滚动 24 小时受 `dailyLimit` 及 `budgetFen` 双重限制。按每条 6 分预留，失败也占用额度。按[短信认证 API 第一档价格](https://help.aliyun.com/zh/pnvs/product-overview/product-pricing/)估算，初始 100 条、600 分的配置约为每 24 小时 6 元。实际账单以供应商为准，其他服务或入口的费用单独核对。

## 安装和验收

1. 合并前核验独立审查、编译、原账号回归和无网络网关测试。执行 `npm ci --ignore-scripts --prefix deploy/stage/sms` 后运行 `node --test deploy/stage/sms/relay.test.mjs deploy/sms-live/relay.test.mjs`。两套程序只共用固定的 SDK 与协议实现，不共用运行环境。部署前执行 `deploy/hk/Assert-ReleaseSource.ps1` 并核对北京正式版本。
2. 先在未配置短信时部署正式程序。没有数据库迁移。锁定同一发布提交，将其 `deploy/sms-live`、`deploy/stage/sms` 和按锁文件安装的 SDK 以相同相对结构放在 `/opt/weiban-sms-live` 下，仅 root 可以修改程序。`commit` 文件记录完整发布提交。不要将测试环境的运行文件一起打包。
3. 在私有存储分别设置网关的 `/var/lib/weiban-sms-live/sealed/cloud.json` 和应用的 `/var/lib/weiban-beijing-prod/app-secrets/phone/channel.json`。两份均有 `environment=live`、`audience=public-cn`、签名、条数和金额限制。网关另有 `id`、`secret`、`token`、`quotaKey`。应用另有 `mode=aliyun`、`relayToken`（与网关 token 一致）、`indexKey`。三个本地密钥独立随机生成，使用 32 字节十六进制表示。不得配置单号白名单、体验授权或强绑日期。索引密钥在首次绑定前应单独加密备份，后续部署须原样保留，轮换云端密钥不要更改索引。
4. 运行文件属主 1000，文件权限 0600。应用目录下 `ipc` 和网关状态目录下 `quota` 子目录权限 0700。`quota/issued.json` 仅初次安装初始化为空数组。持久化额度，不在重启或站点回退时重置。运行 `bash start.sh <当前完整发布提交>`，独立容器只读取网关专属配置，持锁使用额度台账。应用通过只读挂载中的 Unix 套接字访问，无需开放短信端口。
5. 核实两侧一致、健康和凭据权限后，只对正式应用设置 `PHONE_LOGIN_FILE=/run/weiban/phone/channel.json`，保持其他环境项不变。检查 HTTPS 登录方式、旧账号入口、密码重置、短信网关健康、原免费线路和原服务健康。不用真实账号代发验证码。一次真实的收码与登录由账号本人完成，不能用健康探测代替。
6. 异常时撤下应用的 `PHONE_LOGIN_FILE` 并仅重建应用，保留登录方式、绑定数据、加密配置与额度计数。停止网关，不删除历史记录，不放宽权限。