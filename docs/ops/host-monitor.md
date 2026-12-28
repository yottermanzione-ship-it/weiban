# 北京服务器企业微信告警

本版单独部署在宿主机。保留原磁盘检查，不改应用容器、网页、数据库结构、支付开关、备份开关和上传目录。

## 收件范围

每分钟一次。连续两次异常才报警，恢复也要连续两次。群内只发送北京时间、错误类别、资源读数和汇总笔数。无消息时不推送。禁止把真实机器人地址写入仓库、命令行、日志、截图或工单。已暴露的机器人凭据应在企业微信侧轮换。接入方式见[腾讯云的企业微信群机器人文档](https://cloud.tencent.com/document/product/1759/128391)。

| 检查 | 何时触发 |
|---|---|
| 系统盘和内存 | 已用磁盘达到 80% 提醒、90% 严重，可用空间降到 6 GiB 提醒、3 GiB 严重。可用文件编号剩 10% 或 3%、可用内存剩 10% 或 5% 分别提醒或报严重。 |
| 应用和数据库 | 指定 Compose 项目的 app、caddy、postgres 停止或不健康，或者公网健康接口、数据库或加密检查异常。 |
| 备份 | 定时器停用、定时执行失败、距成功超过 30 小时。可选的 lastBackupBytes 以字节指定最近一次完整备份大小，按 120% 加 3 GiB 留出余量。更换基准需刷新配置。删除基准只表示停止评估。 |
| 收款 | 只读核对已有扫码订单与收款记录、积分流水、会员开通记录。缺少凭证或不一致时报严重。另列非汇总的待核对通知，未确认付款时禁止补发。没有匹配到收款凭证的普通待付款订单不触发误报。 |
| 监听失联 | 开放扫码收款时，设备未激活、断开、心跳超过两分钟或有积压。容器或收款快照读不到时单独提醒，不清除旧告警。 |

单笔异常在微伴管理端的到账记录中复核。通知摘要不等于单笔入账。无法发现银行或支付平台已收款、设备未上报且微伴没有任何凭证的单笔交易。待核对数量不变也会跟踪最新未解决通知的时间。只有人工核算后才在原后台处理。新增一人付项目不在本次上线范围。

### 已看过的历史通知

明确标记为 `notice_summary` 的汇总始终不进入提醒。对已经人工核对、确认无需继续提醒的历史记录，只在主机上保存本机专用的 `/etc/weiban-monitor.reviewed`，由 root 持有，权限 0600。文件可选，格式为 JSON 对象 `{"keys":[]}`。唯一字段 keys 为不超过 400 个不重复摘要组成的数组。摘要算法是对到账记录内部编号、半角冒号和当前原因拼成的 UTF-8 字节做 SHA-256，写成小写十六进制。不得把实际编号、摘要或原文放进仓库或群消息。

仅对仍未关联订单的 `no_order` 或 `notice_uncertain` 记录逐条生效。新通知即使金额相同也照常检查。原因改变、关联订单、已付款却未入账、手工认领错误、监听中断和积压不受影响。无效配置会报告收款采样不可用。撤销时从文件中移除对应摘要。操作不改收款数据、订单、后台状态和积分。更新时须核对历史范围，不应把所有未知通知都标成汇总。

## 安装与权限

由系统时钟按整分钟触发，上一轮返回失败也会重新触发。北京宿主 systemd 255 以只读凭据挂载和访问控制列表授权。运行时已验证目录 0550、文件 0440，均属 root。只读目录也允许 0500、文件 0400，禁止普通可写目录代替该挂载。无消息时本地检查凭据格式，不向群发空消息。检查时需用固定巡检用户，加载相同的 LoadCredential 和只读采样目录。当前宿主的动态用户读不到备份的系统服务状态。

- 先执行仓库的发布来源核验脚本，核对 CI、运维增量和独立审查记录。只部署同一提交下的 monitor.py、sample.py、weiban-monitor.service、weiban-monitor.timer。配置模板不含凭据。
- 要求 Linux、Python 3.10+、systemd 和现有北京 Compose。建立同名独立系统用户组与无登录用户 weiban-monitor，不加入 docker 组、不授予 sudo。脚本目录 /opt/weiban-monitor 为 root 所有 0755，脚本为 0644。单元放在 /etc/systemd/system。配置 /etc/weiban-monitor.json 由 root 持有、组为 weiban-monitor、0640，参考 [模板](../../deploy/monitor/monitor.example.json)。将机器人 key 由运维保密通道写入 /etc/weiban-monitor.wecom，root 所有 0600，使用 systemd LoadCredential 传入进程。群机器人只接受固定腾讯域名的 HTTPS 地址。
- 仅 sample.py 作为受信任的短时准备步骤读取容器列表并执行限时只读事务，只写 /run/weiban-monitor-sample/host.json 汇总，不获取原文、不导出账号和订单。巡检用户只读聚合数据。快照距今超过 30 秒不可信。hostSample 为 true 时 paymentUid 必须为 null，不能同时读取其他支付统计。
- 状态目录 /var/lib/weiban-monitor 属于巡检用户 0700。第一次通过巡检用户执行 /usr/bin/python3 -I -B /opt/weiban-monitor/monitor.py --init，拒绝覆盖旧队列。先用 systemd-analyze verify 验证单元，再在同样的凭据与权限下运行 --inspect 进行无发送检查。确认探针结果后启用 weiban-monitor.timer。随后的配置和密钥更新在下一轮生效。
- 通过 systemctl status weiban-monitor.timer 与 journalctl -u weiban-monitor.service 查看结果。队列先写盘，只有 HTTP 200 且企业微信回包 errcode 为整数 0 才移除对应的一批。每条文本最多 1850 个 UTF-8 字节，每轮最多 3 批。队列最多 128 条，接近上限先排空。网络超时或进程在确认后、写盘前退出可能重复通知。仅确认送到机器人，不能证明手机展示了每条消息。
- 需要停用可执行 systemctl disable --now weiban-monitor.timer，等现有单次检查结束。回滚时保留状态队列，旧版本不认识新增状态时勿覆盖。所有操作均不得重启微伴或恢复备份。
- 本机直发模式的 heartbeat 为 null。整机掉电或网络全断时，此机无法给自己发告警。完整覆盖需独立站外接收端和失联检查，另行配置。保留原 HTTPS 事件与独立心跳双端点模式。

## 验证

运行 `python3 -IB deploy/monitor/test_monitor.py`。另在专用的回环地址 PostgreSQL 测试库设置 PGHOST、PGDATABASE、PGUSER 和 PGPORT，运行 `python3 -IB deploy/monitor/test_scan.py /usr/bin/psql`。该组用例只建临时表，完成后回滚。真实生产环境严禁运行测试库用例。
