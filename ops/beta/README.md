# 急急短线王 Beta

Beta 入口：`https://zhouying.cn/jijiking/beta/`。只开放游客和合成行情，不接正式账号、正式房间或真实行情。Beta 具备开局前自动交易说明、策略确认、原房间再来一局，以及结算策略和并列提示。

## 首次部署

1. 在现有服务器确认 3738 空闲。在新的 `/opt/jijiking-beta` 目录部署 Beta 分支经过验收的固定提交，保留 assets、lobby.css 和 auth.cjs。不要覆盖 `/opt/jijiking`。确认 `/usr/bin/node` 是受支持的 Node.js，可调整 Beta 单元中的绝对路径。
2. 把 `jijiking-beta.service` 安装为 `/etc/systemd/system/jijiking-beta.service`，执行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now jijiking-beta.service`。调用 `curl -fsS http://127.0.0.1:3738/jijiking/beta/` 验证应用启动，访问普通 `/jijiking/` 应返回 404。
3. 将 `nginx-location.conf` 的两条 location 加入现有域名 HTTPS server 块。不要替换已有 location。先 `sudo nginx -t`，通过后 `sudo systemctl reload nginx`。验证外网 Beta 页面及样式、游客建房／加机器人／完成一局／原房间再来一局，以及正式首页仍可用。
4. 回退时先移除本文件加入的两条 location，检查配置后重载 Nginx，再停用 Beta 服务。不重启正式服务。

## 更新与晋级

Beta 更新仅替换独立目录内的文件，且仅重启 Beta 服务。本轮 Beta 房间会清空，正式房间不受影响。Beta 分支推送本身不发版，正式站仍由单独的发布记录控制，必须在 Beta 验收并获明确上线确认后才可更新正式发布记录。

本地回归：`node --test`。本地 Beta：`JIJIKING_BETA=1 PORT=3738 node server.cjs`，打开 `http://127.0.0.1:3738/jijiking/beta/`。

## 策略工坊验收

- 没有房间时，进入策略工坊能看到 10 套内置策略。选择一套并设为进房默认，新建或加入等待中的好友房会自动启用。
- 在「我的方案」选一个槽位，改逻辑、涨跌阈值和模拟杠杆。保存草稿不改当前房间；在等待中的房间点击「用于当前房间」，房间策略才会改变。
- 开局后，本局策略保持锁定。默认策略及草稿仅存在当前浏览器；不会改正式版帐号、房间或真实行情。

## 策略工坊：独立测试账号与 AI 钻石

Beta 测试账号不接受正式版 Cookie，账号库与正式版隔离。游客仍可正常试玩。
每个测试账号共有 10 颗钻石；AI 成功生成或修改模拟策略草稿时扣 1 颗。
失败不扣，余额与最近的 AI 草稿跨设备和重启保存。每个方案保存一份最新的
AI 草稿；「使用这套方案」仍需另行点选，不会自动切换或下单。

默认不调用模型。启用需在服务器为 `jijiking-beta.service` 创建独立的
systemd drop-in（不修改自动部署的 20-auto-release.conf），例如：

```ini
[Service]
LoadCredential=ark-api-key:/etc/jijiking-beta/ark-api-key
Environment=JIJIKING_ARK_MODEL=REPLACE_WITH_ARK_MODEL_ID
```

把独立的方舟测试 Key 保存到上面的文件，权限 0600、root 所有。不要把密钥
写入浏览器、Git、聊天或命令历史。模型须支持非思考模式的 Chat Completions
JSON 输出。配置后执行 `sudo systemctl daemon-reload` 和
`sudo systemctl restart jijiking-beta.service`；只会重启 Beta，可能清空其
当前房间。配置只需一次，Git 自动发布不会覆盖 drop-in。
建议在方舟侧设置测试预算和限额。Beta 服务按北京时间每日最多调用 30 次
（失败也计入第三方调用上限，不扣用户钻石）。接通后先用独立测试账号验证
生成、修改、余额变化和故障提示。模型只产出游戏已经支持的结构化参数；
不会执行任何模型生成的代码，也不接入真实交易。
