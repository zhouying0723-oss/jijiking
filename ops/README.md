# 急急短线王：人工确认的生产发布

生产地址 `https://zhouying.cn/jijiking/`。普通代码推送、合并或 PR 都不会发版。发布动作是：收到确认后，把 `production-release` 分支上 `ops/production-release.tsv` 单独更新为审过的一条记录。服务器每约 3 分钟通过 GitHub 官方 API 读取它，只应用固定范围的变更。部署不需要在 GitHub 保存阿里云凭证，也无需把 SSH 暴露给 GitHub runner。

## 一次性安装（服务器管理员）

1. 先检查公开的 `production-release` 分支当前记录指向正在运行的版本；本方案初始记录是 `52724a5`，与当前线上两个文件一致。因此安装本身不重启游戏。
2. 从已审查、固定提交的源代码取得本目录三个文件，核对内容后，在目标服务器执行：

   ```sh
   sudo install -D -o root -g root -m 0755 ops/jijiking-release.sh /usr/local/libexec/jijiking-release
   sudo install -o root -g root -m 0644 ops/jijiking-release.service ops/jijiking-release.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start jijiking-release.service
   sudo systemctl enable --now jijiking-release.timer
   ```

3. 检查 `systemctl list-timers jijiking-release.timer`、`sudo journalctl -u jijiking-release.service -n 20 --no-pager`，以及外网游戏页。可用 `sudo systemctl disable --now jijiking-release.timer` 暂停自动检查。不要把不受信任的代码直接在服务器以 root 运行。

## 后续发布

- 先测试拟发布的固定提交，并核对它与当前版本的差异。此流程只发布 `index.html` 和 `server.cjs`；如果发版还依赖样式、图片、其他模块或数据迁移，不走这条流程。原有账号存储、网站首页、Nginx 和其他服务不动。
- 确认用户同意此时中断现有好友房，再更新发布分支的记录。记录只有一行，三个字段用 Tab 分隔：完整提交 SHA、该提交 index.html 的 SHA-256、该提交 server.cjs 的 SHA-256。仅可信仓库写入者可操作该分支；建议限制或保护其写入，不接 PR 自动触发部署。
- 服务器校验哈希、检查 Node 语法、临时备份、仅重启游戏服务、比较本地响应；失败会恢复文件并重启旧版本。同一份失败记录不会反复触发。成功后从外网核对页面响应；手动回退时，确认后写入此前健康版本的记录。
- 运行 `node --test` 可验证匹配、坏下载不覆盖、成功发版及健康检查失败回退。测试不连接生产服务器。
