# 北京生产运维

`app.weiban.online` 提供用户端、同源 API 和实时连接，`admin.weiban.online` 提供后台。北京的正式应用使用 Compose 项目 `weiban-bj-prod`。它的 PostgreSQL、媒体和密钥位于 root 专属目录 `/var/lib/weiban-beijing-prod`。旧站的官网、下载和历史后台使用独立的 `weiban-bj-entry` 项目和 SQLite。域名和实际进程的验收都应从公网进行。

## 发布新版应用

### 日常 SSH 发布

先确认目标是通过仓库发布检查的正式 `main` 提交，在 GitHub Actions 手动运行 **Package Beijing release** 并选 `main`。工作流成功后，从该次运行取得数字运行编号和完整提交 SHA。在本机仓库根目录运行下列命令。

```powershell
$release = './deploy/beijing/ssh/Release-Beijing.ps1'
$liveCommit = (& $release status | ConvertFrom-Json).commit
& $release prepare --run $runId --commit $targetCommit --previous $liveCommit
& $release check --run $runId --commit $targetCommit --previous $liveCommit
& $release apply --run $runId --commit $targetCommit --previous $liveCommit
& $release status
```

`prepare` 用 GitHub 校验发布包，可提前下载并缓存。`check` 才在北京运行安装前检查，`apply` 发布后应看到 `status` 返回目标提交。若连接中断，先看现行提交再重试。重新检查同一包时保留原包对应的 `$liveCommit`。包没有数据库迁移且安装器与北京受信模板一致时，才可以走这条日常通道。

本机需有 PowerShell 7、Python 3.11+、已登录 `github.com` 的 GitHub CLI、支持 `ssh-keygen -Y` 的 OpenSSH 和 `age`。`age` 未加入系统路径时，把 `--age <可执行文件>` 放在操作名之前。默认从 `~/.ssh` 读取 `weiban_bj_release_ed25519` 登录密钥、独立的 `weiban_bj_release_sign_ed25519` 签名密钥，以及 `weiban_beijing_verified_hosts` 中已核验的主机公钥。发布包默认缓存到 `~/.cache/weiban-beijing-release`。

单独传文件使用只开放 SFTP 的 `wb-upload`。本机的 `wb-beijing-upload` 别名应指向该账号，使用相同的已核验主机公钥和登录密钥，启用 `BatchMode` 和 `StrictHostKeyChecking`。上传目录是 `/incoming`。日常发布由北京从 GitHub 获取已签名请求指定的 ZIP，SFTP 收件箱里的文件不会自动发布。

```text
sftp wb-beijing-upload
sftp> put ./本机文件 /incoming/本机文件
sftp> bye
```

日常检查、发布和上传直接走 SSH。首次开通、轮换公钥、宿主密钥变化、更新受信任的网关或安装器和应急恢复由管理员使用腾讯云控制台。网关源文件为 `deploy/beijing/ssh/weiban-beijing-release`，安装到 `/usr/local/sbin/weiban-beijing-release`。`wb-release` 登录后只执行这条固定命令，`wb-upload` 限制在 SFTP 收件箱。管理员核对来源后，从仓库 `deploy/beijing/apply-release.py` 安装 root 所有的模板 `/usr/local/libexec/weiban-beijing-release/apply-release.py`。登录公钥和独立签名公钥由管理员录入，私钥留在本机。

在装有 Python 3.11+、OpenSSH 和 `age` 的一次性 Linux 容器内，可用 root 运行 `python3 -B -m unittest discover -s deploy/beijing/ssh -v`。测试使用临时密钥和模拟发布包。

### 受信构建机及管理员发布流程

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

- [公开微博配图的容量控制和历史图转换](weibo-space.md)说明试算、备份界限、分批写入和验证步骤。

- `weiban-beijing-backup.timer` 在北京时间每天 04:00 左右运行，使用业主的离线 age 公钥加密数据库和媒体。完整目录含 `manifest.txt`、`SHA256SUMS`、`database.dump.age`、`media.tar.age`。用 `systemctl list-timers weiban-beijing-backup.timer` 和 `journalctl -u weiban-beijing-backup.service` 查看安排与执行结果。
- 新站是单系统盘。磁盘巡检每十分钟检查一次；达到 80%/90% 时在管理后台发出警告/严重提醒。离机保存的备份要另外核对摘要和解密能力，服务器本地的定时器只负责本机备份。
- 灾备恢复使用新的空项目，先关闭消费任务与收款写入。恢复完整数据库、媒体、对应的 KEK、Web Push、运行配置和官方 APK。校验媒体、加密数据密钥、聊天、余额和订单后再让该项目持有唯一写入权。香港停止后仍可通过北京机器的腾讯云控制台和业主的离线恢复材料执行。
- 旧站资料另含历史 SQLite、历史媒体、官网镜像、密封配置、停用渠道的冷档案及各自校验清单。SQLite 需要一致性快照，不能只复制活动数据库的主文件。冷档案恢复后保持原来停用的渠道状态。
