# 北京生产运维

`app.weiban.online` 提供用户端、同源 API 和实时连接，`admin.weiban.online` 提供后台。北京的正式应用使用 Compose 项目 `weiban-bj-prod`。它的 PostgreSQL、媒体和密钥位于 root 专属目录 `/var/lib/weiban-beijing-prod`。旧站的官网、下载和历史后台使用独立的 `weiban-bj-entry` 项目和 SQLite。域名和实际进程的验收都应从公网进行。

## 发布新版应用

使用完成仓库发布检查的提交。在受信任的构建机上，使用 PowerShell 7、Git、支持 Linux/amd64 的 Docker Buildx。生产机器只加载已经构建的镜像。下面的检查沿用仓库要求的发布来源闸门，通过正式域名获取北京当前提交。

也可以在 GitHub Actions 手动运行 `Package Beijing release`，选择 `main`。它用同一套脚本构建并保留三天的发布包，机器上没有任何生产私钥。下载时核对本次运行的完整提交号，并从受信任的该次运行取得发布清单和安装程序的 SHA256。

```powershell
./deploy/beijing/New-Release.ps1 -Ref origin/main -CheckOnly
./deploy/beijing/New-Release.ps1 -Ref origin/main -OutputDirectory C:/wb-releases/本次发布
```

将本次生成的 `images.tar`、`release.json` 和 `apply-release.py` 传到北京。普通上传目录中的文件要先复制进 root 所有、权限 0700 的独立目录，并与构建机报告的摘要核对。管理员可在腾讯云实例的「执行命令」操作，无需为上传账号开放 Docker 管理权限。

```bash
# 在 root 私有发布目录内，先用构建机给出的两个真实摘要校验。
echo '构建机显示的SHA256SUMS摘要  SHA256SUMS' | sha256sum -c -
sha256sum -c SHA256SUMS
python3 -I ./apply-release.py "$PWD" 发布清单SHA256 --check
python3 -I ./apply-release.py "$PWD" 发布清单SHA256
```

程序检查持有写入权的机器、当前部署提交以及镜像字节和来源。它保留当前数据库、官网和历史后台的网络及数据卷，只更新应用和边缘镜像。有数据库迁移时，它先保存完整备份，再停应用并调用该版本的迁移入口。普通构建启动失败会重新使用发布前的镜像。涉及数据库迁移的失败应核对已执行的迁移后继续修复，恢复旧版时需要兼容的数据库或已验证备份。

更新完成后检查 `/health`、`/.well-known/weiban-release`、后台、聊天连接、旧安卓更新和安装包分段下载。升级保留的配置在 `/var/lib/weiban-beijing-prod/releases/<提交>/`。如果发布涉及 Caddy 路由或 Compose 布局，请同步审查北京宿主持久配置，再在独立项目验证。新版镜像自带的 Caddyfile 会被现场的五域配置覆盖。

## 备份与恢复

- `weiban-beijing-backup.timer` 在北京时间每天 04:00 左右运行，使用业主的离线 age 公钥加密数据库和媒体。完整目录含 `manifest.txt`、`SHA256SUMS`、`database.dump.age`、`media.tar.age`。用 `systemctl list-timers weiban-beijing-backup.timer` 和 `journalctl -u weiban-beijing-backup.service` 查看安排与执行结果。
- 新站是单系统盘。磁盘巡检每十分钟检查一次；达到 80%/90% 时在管理后台发出警告/严重提醒。离机保存的备份要另外核对摘要和解密能力，服务器本地的定时器只负责本机备份。
- 灾备恢复使用新的空项目，先关闭消费任务与收款写入。恢复完整数据库、媒体、对应的 KEK、Web Push、运行配置和官方 APK。校验媒体、加密数据密钥、聊天、余额和订单后再让该项目持有唯一写入权。香港停止后仍可通过北京机器的腾讯云控制台和业主的离线恢复材料执行。
- 旧站资料另含历史 SQLite、历史媒体、官网镜像、密封配置、停用渠道的冷档案及各自校验清单。SQLite 需要一致性快照，不能只复制活动数据库的主文件。冷档案恢复后保持原来停用的渠道状态。
