# lifediary-relay（中继节点）

哑中继：WS 设备转发 + REST 反向代理 + 名册 / 加入码 / 配对。不解析业务语义、不改写正文；
配对码与设备令牌只存 sha256，日志不含 payload。

```
手机 ──→ 中继（VPS） ──→ 电脑（harness，任务主机）
              ↑ 两端都主动连中继；中继持固定公网地址
```

## 部署（推荐：VPS + Node 20 + systemd）

前提：一台公网 VPS，放行 TCP 端口（默认 `8084`，WS 与 HTTP 同端口，只放行这一个就够）。

1. 服务器装 Node 20 与 pnpm（`corepack enable`）。
2. 把仓库的 `ts/` 工作区传上去（至少 `packages/shared`、`apps/relay`、`pnpm-lock.yaml`、
   `packages/shared` 的源码要齐——relay 依赖 `@lifediary/shared`），然后 `pnpm install --frozen-lockfile`。
3. 环境变量（systemd `Environment=` 或 `EnvironmentFile=`）：

   | 变量 | 默认 | 说明 |
   | --- | --- | --- |
   | `RELAY_PORT` | `8084` | 监听端口 |
   | `RELAY_HOST` | 空（全部网卡） | 监听地址。前面有 TLS 反代（同机）时设 `127.0.0.1`，8084 就不对公网（2026-12-22） |
   | `RELAY_STORE_PATH` | `.data/relay-state.json` | 名册落点（码与令牌只存 sha256） |
   | `RELAY_OWNER_TOKEN` | 空（仅本机可管理） | **公网部署必配**：签发加入码 / 撤销设备 / 设主机位都要它。2026-11-14 起本机判定改用真实对端地址（不再信任 `x-forwarded-for`），不配令牌 = 只有服务器自己（loopback）能管，电脑端「接入中继」「添加手机」会 403 |
   | `RELAY_CODE_TTL_SECONDS` | `300` | 配对码有效期 |
   | `RELAY_MAX_DEVICES` | `32` | 设备上限 |
   | `RELAY_MOBILE_PROXY_ENABLED` | 开 | `off` = 手机反代与扫码加入整体 404 |

4. systemd 单元示例（路径按实际仓库落点调整）：

   ```ini
   [Unit]
   Description=lifediary relay
   After=network-online.target

   [Service]
   WorkingDirectory=/opt/lifediary/ts
   Environment=RELAY_PORT=8084
   Environment=RELAY_STORE_PATH=/var/lib/lifediary-relay/state.json
   Environment=RELAY_OWNER_TOKEN=<随机长串>
   ExecStart=/usr/bin/pnpm --filter @lifediary/relay start
   Restart=always
   RestartSec=3

   [Install]
   WantedBy=multi-user.target
   ```

5. 探活：`curl http://127.0.0.1:8084/healthz`（2026-11-14 新增，`{ok:true, onlineDevices}`，
   最小响应，给监控用）；要看协议版本用 `curl http://127.0.0.1:8084/api/relay/info`
   （免鉴权，不含密钥，返回 `{name, protocolVersion, pairing, onlineDevices}`）。
   没部署 `www/` 时 `GET /` 与 `/app.js` 回 404（不会抛栈刷 journal）。

6. **SSH 只认密钥（2026-11-14 加固，照抄即可）**：先把本机公钥装进
   `/root/.ssh/authorized_keys`（目录 700、文件 600），**用 `ssh -i` 实连验过**，再写
   `/etc/ssh/sshd_config.d/99-hardening.conf`：

   ```ini
   PermitRootLogin prohibit-password
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   X11Forwarding no
   MaxAuthTries 3
   LoginGraceTime 30
   ClientAliveInterval 120
   ClientAliveCountMax 2
   ```

   `sshd -t` 通过后 `systemctl reload ssh`；改完必须再用密钥连一次，并用只带密码的客户端
   确认被拒（防盗锁死）。root 密码换成随机值后写在只有 root 可读的文件里，不进仓库、不进日志。
   另外把 journal 限一下：`/etc/systemd/journald.conf.d/99-relay.conf` 写
   `[Journal] SystemMaxUse=200M`；`.data/` 700、状态文件 600。

## 两端怎么挂上来

**电脑（harness，任务主机）**——`.env`：

```ini
RELAY_ENABLED=1
RELAY_URL=ws://<vps-ip>:8084      # 走反代（HTTPS）时写 wss://<主机名>，二维码跟着变 https
RELAY_TOKEN=<中继签发的 deviceToken>
RELAY_DEVICE_NAME=书房主机
```

`RELAY_TOKEN` 的来历（在中继所在机器上执行，owner 令牌内网直通或带 `RELAY_OWNER_TOKEN`）：

```bash
# 1. 签一枚加入码
curl -s -X POST http://127.0.0.1:8084/api/relay/pair/code
# 2. 用码换设备令牌（deviceToken 只回这一次，立刻抄下来）
curl -s -X POST http://127.0.0.1:8084/api/relay/join \
  -H 'content-type: application/json' \
  -d '{"joinCode":"<上一步的 code>","deviceName":"书房主机","platform":"desktop"}'
```

填好后重启 harness；连上后中继把它记为名册设备，`/api/relay/home-device` 可把它设为任务主机。

**手机**——不用任何手工配置：电脑 web 端 `设置 → 连接 → 经中继添加设备` 出二维码，
手机 App 扫码即加入（拿自己的 deviceToken，之后走中继；换 WiFi / 用流量都能连）。

## 日常运维

- 名册 / 设备列表：`GET /api/relay/devices`；改名 / 撤销 / 设主机位见 `src/server.ts` 路由表。
- 加错或换机：撤销旧设备（令牌立即失效 + 踢下线），重新出码。
- 名册文件可随迁移搬迁（只存 sha256，不含明文凭据）。

## HTTPS（反代，2026-12-22）

中继本体只跑明文 HTTP（`:8084`，WS 与 REST 同端口）。对公网用就把 TLS 终结放在它前面：

```
手机 ──https/wss(443)──→ nginx ──http──→ relay(127.0.0.1:8084)
```

为什么：明文下手机→中继链路里的 `Authorization` 与消息内容可被抓包看到（见 `docs/基线文档/系统架构.md` §7）。

### 1. 一个主机名

- 自己的域名（推荐）：A 记录指向 VPS IP；
- 没域名：`sslip.io` 这类「把 IP 写进域名」的免费解析——`1.2.3.4.sslip.io` 就解析到 `1.2.3.4`。

### 2. nginx 反代

配置样例：`deploy/nginx-relay.conf.example`。把 `RELAY_DOMAIN` 换成你的主机名：

```bash
apt-get install -y nginx
cp deploy/nginx-relay.conf.example /etc/nginx/sites-available/lifediary-relay
sed -i 's/RELAY_DOMAIN/你的主机名/g' /etc/nginx/sites-available/lifediary-relay
ln -sf /etc/nginx/sites-available/lifediary-relay /etc/nginx/sites-enabled/lifediary-relay
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
```

三样不能少：`Upgrade`/`Connection` 头（WebSocket）、`proxy_buffering off`（SSE 流式）、
`proxy_read_timeout` 拉长（长连接）。`X-Forwarded-For` 用 `$remote_addr` 覆盖——中继拿它做加入码限流
（只取第一段，不能把客户端自带的头透进去）。

### 3. 证书（Let's Encrypt）

常规：`certbot --nginx -d <主机名>`（HTTP-01，**要求 80 端口公网可达**）。

国内云主机若 80 未备案被拦 / 跨网连接被重置（常见：部分节点 200 部分「Connection reset by peer」），
HTTP-01 过不了——改走 **TLS-ALPN-01（443 端口）**，用 acme.sh（Certbot 不支持 ALPN）：

```bash
systemctl stop nginx   # ALPN 校验要独占 443
acme.sh --issue --alpn --tlsport 443 -d <主机名> --keylength ec-384 \
  --pre-hook "systemctl stop nginx" --post-hook "systemctl start nginx"
acme.sh --install-cert -d <主机名> --ecc \
  --key-file /etc/nginx/ssl/lifediary-relay.key \
  --fullchain-file /etc/nginx/ssl/lifediary-relay.crt \
  --reloadcmd "systemctl reload nginx"
acme.sh --install-cronjob
```

防火墙：`ufw allow 80/tcp`（HTTP→HTTPS 跳转）与 `ufw allow 443/tcp`；云上安全组同样要放。

### 4. 反代侧必配 / 收紧

- **`RELAY_OWNER_TOKEN` 必配**：反代与 relay 同机时对端地址恒为 `127.0.0.1`。2026-12-22 起带
  `x-forwarded-for` / `x-real-ip` / `forwarded` 的请求**一律按非本机**处理（不再享受 loopback 免令牌），
  没配令牌时管理面（签发加入码 / 撤销设备）全 403。
- `RELAY_HOST=127.0.0.1` 让 relay 只听本机，8084 就不用到公网开。手机还在用旧
  `http://<ip>:8084` 时先别关这个口，等手机重扫过一次再说。

### 5. 电脑端换成 https

`.env` 把 `RELAY_URL` 改成 `wss://<主机名>`（harness 自动推成 `https://<主机名>` 给二维码，见
`ts/apps/server/src/relay-config.ts` 的 `normalizeRelayHttpBase`），重启 harness。之后
「设置 → 连接 → 经中继添加设备」出的二维码里 `u=` 就是 https，**手机重扫一次**加入即可。
