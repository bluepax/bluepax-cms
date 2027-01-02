# 部署 BluePax CMS

[English](README.md) | 简体中文

一个站点一个实例：`cms` 容器（管理界面、全部接口与后台角色在同一个 Node.js 进程中）加 PostgreSQL，用 docker compose
运行。只支持 Docker 容器这一种部署方式：负责 HTTPS 的网关也是容器，与 `cms` 接在同一个 Docker 网络上，按容器名转发，
服务器上不为 CMS 开放端口。背景与决策见[设计规范](../docs/spec/README.md)第 2、21–23 章、
[ADR 0015](../docs/adr/0015-image-compose-and-startup.md) 与
[ADR 0068](../docs/adr/0068-docker-only-deployment.md)。

| 文件                       | 用途                                                  |
| -------------------------- | ----------------------------------------------------- |
| `docker-compose.yml`       | `cms` + `postgres`，卷 `pgdata`、`uploads`、`backups` |
| `.env.example`             | 全部设置，复制为 `.env`                               |
| `gateway/`                 | 网关：Caddy 容器与它的 `conf/Caddyfile`               |
| `docker-compose.local.yml` | 只用于在自己电脑上试用                                |
| `Dockerfile`               | 镜像 `ghcr.io/bluepax/bluepax-cms`                    |
| `dev/`                     | 仅用于开发的数据库与 S3 模拟服务，不要用于生产        |

## 快速开始

从一台空服务器到用 HTTPS 打开后台。需要：

- 一台 Linux 服务器，装好 Docker 与 compose 插件（`docker compose version` 能显示版本号，2.24.4 或更高）；
- 一个给 CMS 用的域名，例如 `cms.example.com`，A 记录指向这台服务器。用 Cloudflare 的，先关掉这条记录的代理（灰色云），
  装好以后再开（见[访客地址与 Cloudflare](#访客地址与-cloudflare)）；
- 服务器的 80 与 443 端口对外放行（云服务商的安全组里也要放行），并且没有被别的程序占用。已经有一个 Caddy 容器占着
  这两个端口的，照样按下面的步骤做，第 3 步改看[已有 Caddy 容器时](#已有-caddy-容器时)。

### 1. 建共用网络

网关与 CMS 在这个网络上互相找到对方，每台服务器建一次：

```bash
docker network create caddy-gateway
```

提示已经存在时不用管，直接用它。

### 2. 启动 CMS

取得文件：

```bash
mkdir -p ~/bluepax-cms && cd ~/bluepax-cms
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/.env.example
```

生成四个密钥并填进 `.env`（已经填过的不会改动）：

```bash
sed -i.bak \
  -e "s|^POSTGRES_PASSWORD=$|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" \
  -e "s|^APP_SECRET=$|APP_SECRET=$(openssl rand -base64 48)|" \
  -e "s|^ENCRYPTION_KEY=$|ENCRYPTION_KEY=$(openssl rand -base64 32)|" \
  -e "s|^BLUEPAX_INSTALL_TOKEN=$|BLUEPAX_INSTALL_TOKEN=$(openssl rand -hex 16)|" \
  .env && rm .env.bak && chmod 600 .env
```

再打开 `.env`，把 `ORIGIN` 改成 CMS 的公开地址，例如 `https://cms.example.com`（带 `https://`，末尾不加斜杠）。然后启动：

```bash
docker compose up -d
```

首次启动会建库并执行全部迁移。`docker compose ps` 中 `cms` 显示 `healthy` 就是好了；这时还不能从浏览器打开，要等下一步
的网关。

### 3. 启动网关

网关放在另一个目录，一台服务器只要一个：

```bash
mkdir -p ~/caddy-gateway/conf && cd ~/caddy-gateway
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/gateway/docker-compose.yml
curl -fsSL -o conf/Caddyfile https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/gateway/conf/Caddyfile
```

打开 `conf/Caddyfile`，把 `cms.example.com` 改成你的域名（与 `ORIGIN` 里的相同），然后启动：

```bash
docker compose up -d
```

Caddy 会自动申请并续期证书，第一次通常不到一分钟。打不开时看 `docker compose logs caddy`：多半是域名还没有指向这台
服务器，或者 80 / 443 端口没有放行。

### 4. 初始化

查看初始化令牌：

```bash
grep BLUEPAX_INSTALL_TOKEN ~/bluepax-cms/.env
```

在浏览器打开 `ORIGIN`，在初始化向导中输入这个令牌，选择企业或博客预设并创建第一个管理员。最后把 `.env` 里的
`ENCRYPTION_KEY` 在服务器之外另存一份：恢复备份要用它。

网站的前台也要放在这台服务器上的，接着看[前台放进容器](#前台放进容器)。

如需无交互初始化空实例：把实例配置文件放进 `./config/`，取消 `docker-compose.yml` 中 `./config:/config:ro` 一行的
注释，并设置 `BLUEPAX_CONFIG_FILE=/config/<文件>.yaml`（示例见 `examples/config/`）。

### 在自己电脑上试用

没有域名和网关时，用一个附加文件把 CMS 开在本机的 `http://localhost:3001`，其他电脑访问不到。不要这样用在服务器上：
没有 HTTPS。不用建网络，也不用网关：先做上面第 2 步的“取得文件”与“生成密钥”，再取得附加文件：

```bash
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.local.yml
```

打开 `.env`，去掉这两行前面的 `# `（Windows 上把文件名之间的 `:` 换成 `;`）：

```
COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml
ORIGIN=http://localhost:3001
```

然后 `docker compose up -d`，打开 `http://localhost:3001`。3001 端口被占用时，在 `.env` 里加一行 `BLUEPAX_PORT=3002`，
并把 `ORIGIN` 的端口改成一样的。“关于”页会提示访客地址是内网地址，试用时不用管。

## 设置

全部设置都是 `.env` 中的环境变量，密钥不放在任何其他地方。

| 变量                           | 说明                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `ORIGIN`                       | 必填。CMS 的公开地址。Delivery API 的媒体地址以它开头，表单提交按它做同源检查；未设置时 CMS 拒绝启动。                          |
| `POSTGRES_PASSWORD`            | 必填。只在创建 `pgdata` 卷时使用，之后修改不会改变数据库密码。                                                                  |
| `APP_SECRET`、`ENCRYPTION_KEY` | 必填。`ENCRYPTION_KEY` 请在服务器之外另存一份：恢复备份后要用同一个密钥才能读出加密保存的凭据，异地备份也用由它派生的密钥加密。 |
| `BLUEPAX_INSTALL_TOKEN`        | 必填。初始化向导会要求输入。                                                                                                    |
| `BLUEPAX_IMAGE`                | 镜像与标签。生产环境固定版本号，升级时修改它。                                                                                  |
| `BLUEPAX_GATEWAY_NETWORK`      | 与网关共用的 Docker 网络，默认 `caddy-gateway`，要事先建好。                                                                    |
| `BLUEPAX_CONTAINER_NAME`       | CMS 容器的名字，默认 `bluepax-cms`，网关按它转发。同一台服务器上的第二个实例要另起名字，见“一台服务器装多个实例”。              |
| `ADDRESS_HEADER`、`XFF_DEPTH`  | 由网关写入的访客 IP 头（见“网关”）。是否经 Cloudflare 由 CMS 自己判断。                                                         |
| `BODY_SIZE_LIMIT`              | 请求体上限，默认 `256M`。必须大于最大上传上限（视频默认 200 MB）；上传以外的请求限制在 10 MB。                                  |
| `BLUEPAX_ROLES`                | `web`、`worker` 或两者（默认），见“角色与单独的 worker”。                                                                       |
| `BLUEPAX_IMAGE_CONCURRENCY`    | 每个 worker 同时处理的图片任务数，1–16（默认 2），见“角色与单独的 worker”。                                                     |
| `UV_THREADPOOL_SIZE`           | 图片处理等阻塞操作使用的线程数，默认 4。`BLUEPAX_IMAGE_CONCURRENCY` 大于 4 时一并调大。                                         |
| `BLUEPAX_CONFIG_FILE`          | 可选，首次启动时用于无交互初始化的实例配置文件。                                                                                |

卷：`pgdata`（数据库）、`uploads`（本地媒体存储，`/data/uploads`）与 `backups`（`/data/backups`）。数据库备份不含
媒体文件：请自行备份 `uploads` 卷，或开启 R2 镜像（见“Cloudflare R2”）。

## 网关

网关终止 HTTPS，经共用网络把请求转发到 `bluepax-cms:3001`。按容器名转发，不要填容器的 IP 地址：它在容器重建后会变。

- [`gateway/docker-compose.yml`](gateway/docker-compose.yml)：Caddy 容器，发布 80 与 443 端口，证书存在 `data` 卷里。
- [`gateway/conf/Caddyfile`](gateway/conf/Caddyfile)：转发规则。它把 `X-Forwarded-For` 覆盖为网关看到的那一个地址，CMS
  只信任这一层代理（`.env` 里默认就是 `ADDRESS_HEADER=X-Forwarded-For`、`XFF_DEPTH=1`），并放行 256 MB 以内的上传。

改过 `Caddyfile` 后，在网关目录执行，不中断访问：

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

共用网络里的容器都能绕过网关直接访问 CMS，也能自报访客地址，所以只接入你信任的容器。数据库不在这个网络上。

### 已有 Caddy 容器时

服务器上已经有 Caddy 容器占着 80 / 443 的，不要再启动第二个，让它与 CMS 在同一个网络上即可：

1. 看它接在哪些网络上（把 `caddy` 换成你的容器名）：

   ```bash
   docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' caddy
   ```

2. 已经接着一个专给网关用的网络时，在 CMS 的 `.env` 里把 `BLUEPAX_GATEWAY_NETWORK` 设为它的名字。没有的，把
   `caddy-gateway` 加进那个 Caddy 自己的 compose 文件（写成 `external: true` 的网络）并重新启动它。
3. 把[示例](gateway/conf/Caddyfile)里的站点一段加进它的 Caddyfile，再重新加载。

用 [CaddyUI](https://github.com/X4Applegate/caddyui) 这类网页界面管理 Caddy 的，第 3 步改在界面里新建一条“代理主机”：

| 字段               | 填什么                                         |
| ------------------ | ---------------------------------------------- |
| 域名               | `ORIGIN` 里的域名，例如 `cms.example.com`      |
| 协议               | `http`                                         |
| 转发主机 / IP      | `bluepax-cms`（`BLUEPAX_CONTAINER_NAME` 的值） |
| 端口               | `3001`                                         |
| 自动 SSL、强制 SSL | 都勾选（默认就是）                             |
| 请求体大小上限     | `0`（不限，默认）或不小于 `256`                |

其他保持默认，不用另外添加请求标头：Caddy 自己会写 `X-Forwarded-For`。

### 用别的网关

其他反向代理没有示例，也没有测试过。它要满足：是容器，并接在共用网络上；转发到 `bluepax-cms:3001`；保留原来的 `Host`；
把 `X-Forwarded-For` 覆盖（不是追加）为它看到的那一个地址；允许 256 MB 的请求体。

### 一台服务器装多个实例

每个实例一个目录、一份 `.env`。第二个实例的 `.env` 里另设两个名字，网关按各自的容器名转发：

```
COMPOSE_PROJECT_NAME=second-cms
BLUEPAX_CONTAINER_NAME=second-cms
```

两个名字在启动前就要设好：`COMPOSE_PROJECT_NAME` 决定数据卷的名字，与别的实例相同就会用到同一份数据库。

### 访客地址与 Cloudflare

CMS 自己判断请求是否经过 Cloudflare，没有开关，也不用在网关里抄 Cloudflare 的地址段：

- 网关给出的地址（没有网关时是连接的对端地址）属于 Cloudflare 官方地址段时，访客地址取 `CF-Connecting-IP`；
- 否则就用这个地址，请求自带的 `CF-Connecting-IP` 不被采信。

所以同一份配置在接入 Cloudflare 前后都能用：

| 部署                               | `.env`                                                |
| ---------------------------------- | ----------------------------------------------------- |
| 网关容器，有没有 Cloudflare 都一样 | `ADDRESS_HEADER=X-Forwarded-For`、`XFF_DEPTH=1`，默认 |
| 在自己电脑上试用（没有网关）       | 不用设置，附加文件已经处理                            |

- 地址段（含 Cloudflare 中国网络的）由 worker 每天从 Cloudflare 官方接口 `api.cloudflare.com` 取一次。取不到时沿用上次
  取到的，从未取到过就用随版本内置的一份，不产生警告——没有接入 Cloudflare、又连不上它的服务器（例如中国大陆的裸机）
  不受影响。
- 后台“关于”页的系统状态里有“访客地址”一项：你这次打开页面是否经过 Cloudflare、系统看到的你的地址、地址段的来源与
  更新时间。部署好后看一眼，地址应当是你自己的公网 IP；如果是内网地址（例如 `172.18.0.1`），说明访客地址没有传过来，
  检查 `ADDRESS_HEADER`，再看下一条。
- 域名有 AAAA 记录（IPv6）时，共用网络也要开 IPv6，否则经 IPv6 来的访客都显示为 Docker 的内网地址：第 1 步改用
  `docker network create --ipv6 caddy-gateway`。只有 A 记录的不用管。
- 不要填 `ADDRESS_HEADER=CF-Connecting-IP`：那样任何能直连源站的人都可以自报地址。
- 开启 Cloudflare 的代理（橙色云）：先用灰色云装好、能用 HTTPS 打开，再切成橙色云，并把 Cloudflare 的 SSL/TLS 加密模式设为
  “完全（严格）”。设成“灵活”会不停地重定向。Cloudflare 按套餐限制请求体大小（Free 与 Pro 为 100 MB），更大的视频传不上来。
- 接入 Cloudflare 后，只放行 Cloudflare 的地址段访问源站的 80 / 443（或启用 Authenticated Origin Pulls）。请在云服务商的
  安全组里限制：Docker 发布的端口会绕过服务器上 ufw 的规则。
  地址段只能说明请求来自 Cloudflare 的网络：出口落在这些地址段里的人（例如用 Cloudflare WARP）直连源站时仍可以
  自带 `CF-Connecting-IP`。
- 网关里已经配置过 `trusted_proxies` 的不用改，结果相同。

CMS 自己不让搜索引擎收录：管理界面与接口都返回 `X-Robots-Tag: noindex`，`robots.txt` 只放行 `/uploads/`。那里的媒体文件
在“SEO → Robots 规则”的“允许搜索引擎索引”打开时可以被收录；关闭时它们也返回 `noindex`，`robots.txt` 禁止全部抓取。给网站
禁止的 AI 爬虫，在这里同样禁止。不要在网关另设这些响应头，也不要在网关拦截 AI 爬虫。管理界面
可以放在 Cloudflare Access 或 IP 白名单之后，但 `/api/*` 与 `/uploads/*` 必须让前台和访客能够访问，`/robots.txt` 要让
爬虫能读到。

## 前台放进容器

前台是另一个容器，与 CMS 一样接入 `caddy-gateway` 网络、不为它开放端口，由网关按容器名转发。这一节以示例前台
[`examples/minimal-site`](../examples/minimal-site/README.zh-CN.md) 为例，从下载到用 HTTPS 打开；自己写的前台或用别的
框架的，见[换成自己的前台](#换成自己的前台)。

先按“快速开始”装好 CMS，并把前台的域名（例如 `www.example.com`）也解析到这台服务器。前台不在 CMS 那台服务器上的，先看
[前台在另一台服务器上时](#前台在另一台服务器上时)。

### 1. 取得示例前台

前台单独放一个目录。`VERSION` 写你的 CMS 的版本号（后台“关于”页可以看到），前台用的 SDK 要与 CMS 同一版本：

```bash
VERSION=1.4.3
mkdir -p ~/bluepax-site && cd ~/bluepax-site
curl -fsSL "https://github.com/bluepax/bluepax-cms/archive/refs/tags/v$VERSION.tar.gz" \
  | tar -xz --strip-components=3 "bluepax-cms-$VERSION/examples/minimal-site"
sed -i.bak "s|workspace:\*|$VERSION|" package.json && rm package.json.bak
```

最后一行把 `package.json` 里只在本仓库内有效的 `workspace:*` 换成版本号，不换的话安装依赖会失败。

### 2. 新建三个文件

都放在 `~/bluepax-site` 里。`Dockerfile`，说明镜像怎么做：先在一个临时镜像里安装依赖并构建，再只把运行要用的部分放进
最终的镜像。

```dockerfile
FROM node:26-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
USER node
EXPOSE 3000
CMD ["node", "build/index.js"]
```

`.dockerignore`，列出不放进镜像的东西。`.env` 里是密钥，一定要写上：

```
.env
.git
.svelte-kit
build
node_modules
```

`docker-compose.yml`，说明容器怎么运行：

```yaml
name: bluepax-site

services:
  site:
    build: .
    # 网关按这个名字转发，同一台服务器上不能重名。
    container_name: bluepax-site
    restart: unless-stopped
    init: true
    env_file: .env
    networks:
      - gateway

networks:
  gateway:
    name: caddy-gateway
    external: true
```

没有 `ports`：服务器上不开放端口，只有共用网络里的容器能访问它。CMS 的 `.env` 里改过 `BLUEPAX_GATEWAY_NETWORK` 的，
这里的 `caddy-gateway` 也改成同一个名字。

### 3. 在 CMS 里登记前台

用管理员账号打开后台的“接入与 API”，下面几项都在这一页：

1. **前台基础 URL** 填前台的公开地址，例如 `https://www.example.com`，保存。
2. 签发 **Delivery Token**，两个范围都保留。它只显示一次，先复制下来。
3. 按需要生成**表单 Key**（要用询盘表单时，先开启询盘模块）和**预览密钥**（编辑器里的“预览”按钮要用）。
4. 想让内容发布后前台立即更新，在 **Webhook** 里填 `https://www.example.com/api/bluepax-webhook`，保存，再点**生成密钥**。
   这是公网地址，“允许内网地址”不用勾选。

### 4. 填写设置并启动

先建好只有你能读的 `.env`：

```bash
cd ~/bluepax-site && touch .env && chmod 600 .env
```

写入下面的内容，把第 3 步得到的几个值填进去，没有生成的留空：

```
ORIGIN=https://www.example.com
BLUEPAX_CMS_URL=http://bluepax-cms:3001
BLUEPAX_DELIVERY_TOKEN=
BLUEPAX_FORM_KEY=
BLUEPAX_PREVIEW_SECRET=
BLUEPAX_WEBHOOK_SECRET=
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1
```

| 变量                          | 说明                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ORIGIN`                      | 必填。前台的公开地址，带 `https://`，末尾不加斜杠。域名要与 CMS 里的“前台基础 URL”相同。                                   |
| `BLUEPAX_CMS_URL`             | 必填。前台的服务端从哪里访问 CMS。同一台服务器上填 `http://` 加 CMS 的容器名与 3001 端口，不必绕到公网；填公开地址也能用。 |
| `BLUEPAX_DELIVERY_TOKEN`      | 必填。读内容与上报 404、爬虫访问用的凭证。                                                                                 |
| `BLUEPAX_FORM_KEY`            | 可选。填了，并且 CMS 开启了询盘模块，前台才有询盘表单。                                                                    |
| `BLUEPAX_PREVIEW_SECRET`      | 可选。填了，前台会先自己检查预览链接；不填时只由 CMS 检查，预览照样能用。                                                  |
| `BLUEPAX_WEBHOOK_SECRET`      | 可选。填了，前台才接收 CMS 的 Webhook。                                                                                    |
| `ADDRESS_HEADER`、`XFF_DEPTH` | 从网关写的请求头里取访客地址，照上面填。不填的话，所有询盘看起来都来自网关，共用一份次数限制。                             |

这些值只在服务端用。`BLUEPAX_CMS_URL` 里的容器名是内网地址，访客打不开，也不该看到：示例前台不会把它写进页面或响应头，
自己写前台时也要做到（见[换成自己的前台](#换成自己的前台)）。

构建镜像并启动，第一次要下载依赖，需要几分钟：

```bash
docker compose up -d --build
```

### 5. 在网关里加上前台的域名

在 `~/caddy-gateway/conf/Caddyfile` 末尾加一段，换成你的域名：

```
www.example.com {
	reverse_proxy bluepax-site:3000 {
		header_up X-Forwarded-For {client_ip}
	}
}
```

然后重新加载：

```bash
cd ~/caddy-gateway && docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

用 CaddyUI 的，照[已有 Caddy 容器时](#已有-caddy-容器时)的表格再建一条“代理主机”：域名填前台的，转发主机填
`bluepax-site`，端口填 `3000`，其余相同。

### 6. 确认接通了

1. 在浏览器打开 `https://www.example.com`，应当看到 CMS 里的站点名称、菜单与已发布的内容。
2. 确认页面与响应头里没有 CMS 的内网地址。这条命令应当输出 `0`：

   ```bash
   curl -sSiL https://www.example.com/ | grep -c 'bluepax-cms:3001'
   ```

3. 设置了 Webhook 的，在“接入与 API”点**发送测试事件**，下方的投递记录应当显示“已送达”。再改一处内容并发布，刷新前台，应当
   看到新内容。
4. 有询盘表单的，提交一条，后台记录的 IP 应当是你自己的公网 IP。

打不开时先看前台的日志：

```bash
cd ~/bluepax-site && docker compose logs --tail 50 site
```

再从前台的容器里访问 CMS，能返回版本号就说明两边是通的：

```bash
docker compose exec site wget -qO- http://bluepax-cms:3001/api/health
```

| 现象                         | 多半是                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| 502                          | 网关找不到前台：容器没有在运行、不在共用网络上，或者 Caddyfile 里的容器名、端口写错。  |
| 503                          | 前台连不上 CMS：`BLUEPAX_CMS_URL` 写错，或者 CMS 没有在运行。                          |
| 500                          | 看日志。常见的是没有填 Token、Token 已吊销，或者 `ORIGIN` 与“前台基础 URL”的域名不同。 |
| 页面能打开，Webhook 投递失败 | 两边的密钥不同；或者服务器访问不了自己的公网地址，见下。                               |

有的云服务器访问不了自己的公网地址。这时 Webhook 地址改填 `http://bluepax-site:3000/api/bluepax-webhook`，并勾选“允许内网
地址”。

### 更新前台

- **只改了 `.env`**（例如换 Token）：执行 `docker compose up -d`，容器会用新的设置重建。只用 `docker compose restart`
  不会读入新的设置。
- **改了代码**：执行 `docker compose up -d --build`。先构建新镜像再换容器，中断几秒。构建失败时，原来的容器继续运行。
- **CMS 升级以后**：把 `package.json` 里 `@bluepax/cms-client` 的版本号改成与 CMS 相同，再执行
  `docker compose up -d --build`。先升级 CMS，再更新前台。
- 每次重建会在服务器上留下旧镜像，`docker image prune` 可以清掉不再使用的。

### 换成自己的前台

第 3–6 步不变，只有镜像要自己做。不论用什么框架：

- 在容器里监听 `0.0.0.0`，不是 `127.0.0.1` 或 `localhost`，否则网关连不上。端口随意，与 Caddyfile 里的一致即可。
- Token 与各个密钥在启动时从环境变量读，不要在构建镜像时传入：写进镜像的密钥，拿到镜像的人都能读出来。名字带“公开”
  前缀的变量（例如 Next.js 的 `NEXT_PUBLIC_`、Vite 的 `VITE_`）会进入浏览器，不能用来放它们。
- 构建镜像时还没有接入共用网络，访问不到 `http://bluepax-cms:3001`。构建时就要读取内容的（静态生成），那一步用 CMS 的
  公开地址。
- 不要把 `BLUEPAX_CMS_URL` 写进页面、脚本或响应头（例如 CSP）。媒体文件的地址直接用接口返回的，CSP 里的媒体域名取
  `/site` 的 `mediaOrigin`。
- 自己的项目有 `package-lock.json` 时，把 `npm install` 换成 `npm ci`，每次装到的依赖都一样。

前台要做的其他事见[前台接入指南](../docs/frontend-integration.zh-CN.md)。

### 前台在另一台服务器上时

步骤相同，有这几处差别：

- 那台服务器也要先建共用网络、启动网关（“快速开始”第 1、3 步）。它的 Caddyfile 里只留前台这一段，删掉
  `cms.example.com` 那段。前台的域名解析到那台服务器。
- `BLUEPAX_CMS_URL` 填 CMS 的公开地址，例如 `https://cms.example.com`。容器名只在同一台服务器上有效。确认接通时，也从前台的
  容器里访问这个地址。
- Webhook 只能填前台的公网地址。
- CMS 放在 Cloudflare Access 或 IP 白名单后面的，要让这台服务器能访问 `/api/*`，让访客能访问 `/uploads/*`。

## 启动与升级

每次启动时，在开始监听之前，CMS 会：

1. 取得 PostgreSQL advisory lock（多个容器同时启动也只迁移一次）；
2. 检查待执行的迁移，有则先写一份全量备份 `/data/backups/pre-migrate-<UTC 时间>.dump`（`pg_dump` custom 格式；
   全新的空数据库不备份）；
3. 执行迁移，安装或升级任务队列（pg-boss，位于数据库 schema `pgboss`），释放锁，然后启动各角色：web 角色提供
   管理界面与接口，worker 角色执行后台任务。

任何一步失败，容器都会退出、不对外服务：`docker compose ps` 显示它在重启且不健康，`docker compose logs cms` 最后是
`startup failed, not serving`。升级持续失败期间，每次重启都复用第一次尝试时的备份，不会重复备份；下一次成功启动后
结束复用。

升级：在 CMS 的目录里修改 `.env` 的 `BLUEPAX_IMAGE`，再执行 `docker compose up -d`；写的是 `latest` 时，先执行
`docker compose pull`。只换镜像，不用重新下载 `docker-compose.yml`。迁移只向前，回到旧版本需要恢复升级前的备份。

`docker compose stop` 时 worker 不再领取新任务，给正在执行的任务 20 秒；仍未结束的任务（例如很大的备份）会被
停止，之后自动重试。

### 从 1.0 升到 1.1

照上面的步骤升级即可：把 `BLUEPAX_IMAGE` 改成 1.1 的镜像（例如 `ghcr.io/bluepax/bluepax-cms:1.1.2`），执行
`docker compose up -d`。迁移前的自动备份照常。升级时有这几件事会发生：

- **看板（`insights` 模块）是关闭的。** 升级不改变原来的界面与权限；要用时由管理员在“设置 → 模块”里开启（见
  “[看板](#看板)”）。
- **站点品牌词最多 20 个。** “设置 → 站点”里原来超过 20 个的，升级后只留前 20 个；被去掉的词写进操作日志
  （“用户 → 操作日志”），可以对照着重新挑选。
- **robots 里屏蔽的 AI 爬虫搬进了爬虫列表。** 原来在 robots 规则里勾选屏蔽的 AI 爬虫，升级后是“SEO → 爬虫”列表里
  各行的“robots 禁止”勾选，顺序不变；前台拿到的 robots.txt 内容与升级前相同。
- **AI 爬虫访问与 301 命中要前台配合才有数。** 这两处的数字由前台上报：前台要把 `@bluepax/cms-client` 升到 1.1 并
  接上上报（见[前台接入指南](../docs/frontend-integration.zh-CN.md)）。前台没升级时 CMS 照常工作，只是这两处
  没有数据。

从 1.1.0 升到 1.1.2 只需换镜像：没有数据库迁移，也没有要手工做的事。1.1.1 只有标签，没有发布镜像。

### 从 1.1 升到 1.2

照上面的步骤，把 `BLUEPAX_IMAGE` 改成 `ghcr.io/bluepax/bluepax-cms:1.2.1`，执行 `docker compose up -d`。从 1.0 可以直接升到
1.2，上一节说的事同时发生。只有一处很小的数据库迁移，迁移前的自动备份照常。升级后有这几件事要看：

- **先看前台有没有“全部文章”与“全部分类”两页。** 升级后 CMS 认识这两种列表页并自动打开，地址由已有的文章与分类模板
  推出（默认是 `/{locale}/blog` 与 `/{locale}/blog/category`），会写进 sitemap 与 llms.txt。前台还没有这两页时，升级后马上到
  “设置 → 前台”把“全部文章”与“全部分类”两个模板清空，前台做好后再填回，否则访客与搜索引擎打开的是错误页
  （照 1.1.2 及更早的示例前台做的会答 500）。做法见[前台接入指南](../docs/frontend-integration.zh-CN.md)。
- **后台换了样式。** 菜单、页面、地址与权限都没有变，也没有要设置的东西。
- **`docker-compose.yml` 不用换。** 仍可用原来的文件，只换镜像。如果换用这一版的 compose 文件，CMS 不再在宿主机上开放
  3001 端口，网关也要是容器（见“[快速开始](#快速开始)”）；装在宿主机上、转发到 `127.0.0.1:3001` 的网关会得到 502。

从 1.2.0 升到 1.2.1 只需换镜像：没有数据库迁移，也没有要手工做的事。这一版修的是示例前台，照它做的网站不会自动得到修复：
请把自己前台的 `Content-Security-Policy` 与示例的 [`csp.ts`](../examples/minimal-site/src/lib/server/csp.ts) 对照一下；
前台用内网地址连接 CMS 的，确认这个地址没有出现在策略里。

### 从 1.2 升到 1.3

照上面的步骤，把 `BLUEPAX_IMAGE` 改成 `ghcr.io/bluepax/bluepax-cms:1.3.0`，执行 `docker compose up -d`。从 1.0 或 1.1 可以直接
升到 1.3，前两节说的事同时发生。有几处数据库迁移（新增 AI 用的表，文章、页面与目录项各加几列），迁移前的自动备份照常。
升级后有这几件事：

- **AI（`ai` 模块）是关闭的。** 升级不改变原来的界面与权限；要用时由管理员在“设置 → 模块”里开启（见“[AI](#ai)”）。
- **不用加环境变量，`docker-compose.yml` 也不用换。** 供应商、密钥与上限都在后台填。
- **前台不用动。** AI 不改变 Delivery API，`@bluepax/cms-client` 可以晚些再升。

### 从 1.3 升到 1.4

照上面的步骤，把 `BLUEPAX_IMAGE` 改为 `ghcr.io/bluepax/bluepax-cms:1.4.3`，执行 `docker compose up -d`。有一个很小的数据库迁移，
迁移前照常自动备份。1.4 去掉了站点的“前台显示时区”设置，也删掉了 `GET /site` 的 `timezone` 字段。这个镜像已包含 1.4.1、
1.4.2 与 1.4.3 的改动，所以下面几段说的事同时发生，其中清 CDN 缓存等几步要手工做（见“[从 1.4.1 升到 1.4.2](#从-141-升到-142)”
与“[从 1.4.2 升到 1.4.3](#从-142-升到-143)”）。

**前台可以晚些再升级。** 为 1.3 做的前台配 1.4 的 CMS 照常工作，只是日期不再按站点时区，而是按前台服务器自己的时区显示（容器里
多半是 UTC）。要让访客看到自己的时间，把 `@bluepax/cms-client` 改为 `1.4.3`，去掉读取 `site.timezone` 的地方，改成在浏览器里
换算（见[前台接入指南](../docs/frontend-integration.zh-CN.md)）。1.4 的前台也能配 1.3 的 CMS，所以先后都可以。

升级之后：

- **每个人在后台看到自己的时间。** 账号默认是“自动”，即浏览器的时区；要固定成某个时区，在“我的账号”里选。
- **每日备份的钟点不变。** 备份时间现在按 UTC 填写，已从站点原来的时区换算好：上海的 03:00 显示为 UTC 19:00。旧时区与
  前后两个时间都记在操作日志里（“用户 → 操作日志”）。有夏令时的地区，换季后备份会跟着差一小时。内容体检改为 UTC 3:00。
- **新询盘的邮件与推送、Management API 的日期筛选都是 UTC。** 发给账号的邮件用该账号选定的时区；导出文件用导出者的
  时区，并在表头写明。
- **1.3 导出的实例配置仍能导入。** 其中的 `site.timezone` 被忽略，`backups.time` 按 UTC 理解：在意钟点的话请自己换算。

从 1.4.0 升到 1.4.1 只需换镜像：没有数据库迁移，没有要手工做的事，前台也不用动。升级后有两处和原来不同：

- **内置爬虫多了 22 个**（百度、搜狗、360、Kimi、腾讯混元、Google 的另外几个等），全部统计、不禁止，所以 robots.txt 不变；
  前台在 1 小时内自动用上新名单。自己添加过同名爬虫的，那一行改为内置，两个勾保留；其中已经禁止的搜索引擎爬虫仍是
  自己的那一行，照旧禁止。
- **“接入与 API”的投递记录默认只看失败的。** 要看其余的，选“全部”。

### 从 1.4.1 升到 1.4.2

只需换镜像，没有数据库迁移。对搜索引擎来说有两处变化。

**媒体文件可以被搜索引擎收录了。** 1.4.1 及以前，`/uploads/` 下的图片、视频、PDF 一律 `noindex`，CMS 的 `robots.txt` 也不让
抓取。现在它们跟随“SEO → Robots 规则”里的“允许搜索引擎索引”，这个开关默认是打开的。不想让媒体被收录，就只能让整个网站
都不被收录。升级后：

1. **CMS 前面有 CDN 的，清一次缓存**，至少清掉 `/uploads/` 下的全部与 `/robots.txt`（Cloudflare：缓存 → 配置 → 清除所有内容，
   或按前缀清除）。这些文件缓存一年，缓存里的旧副本仍然写着 `noindex`。
2. **媒体放在 Cloudflare R2 上的，停用那条响应头规则**（给公开域名设置 `X-Robots-Tag: noindex` 的），这个域名的缓存也清一次，
   再点一次“测试连接”（见“Cloudflare R2”第 3 步）。
3. 看一个文件：`curl -sI https://cms.example.com/uploads/…` 应返回 `x-robots-tag: all`。
4. **曾经在这个开关关闭时保存过 Robots 规则的，核对一遍那里“阻止的爬虫”的勾选**：1.4.1 及以前这样做会清空勾选，再打开
   开关时这些爬虫就被放行了。

**列表第 2 页起，canonical、hreflang、Open Graph 与 JSON-LD 指向这一页自己**，不再指向第 1 页。这要前台来要：升级
`@bluepax/cms-client`，并传 `listPage` 与 `listPageSize`（见[前台接入指南](../docs/frontend-integration.zh-CN.md)的“分页的列表”）。
不改的前台照旧工作。**先升 CMS**：旧版 CMS 会忽略这两个参数。

### 从 1.4.2 升到 1.4.3

只需换镜像：没有数据库迁移，前台不用动。从 1.4.1 或更早的版本可以直接升到 1.4.3，这时上一段要手工做的几步也要做。
升级后有几处和原来不同：

- **内容体检的问题总数会立即变少。** “没有站内链接”这一类去掉了，少的正好是它的条数；趋势图里过去每一天也同样减去，其余
  各类不变。
- **编辑页左上角的返回链接回到打开它的那个页面**，列表的筛选与滚动位置都在，不再一律回到上级列表。
- **目录模块关着时到点的定时发布，不再发布。** 它记为失败；重新开启模块后在首页“定时发布”卡片里标红，由人改期、发布或取消。
  旧版本在模块关闭期间已经发布出去的内容不会撤回，不该在线上的请自己下线。
- **重定向表导出的 CSV 里，路径中的 `%` 写成 `%25`。** 这样原样导入才不会变；1.4.2 及以前导出的文件里有 `%` 的，请重新导出
  再用。引号没有成对的行现在报错，整份不导入。以前导入或编辑时已经被改掉的规则不会自动改回，要手工改。
- **原文里单独成栏、成段或独占一格的数字，AI 译文照搬后不再被标为待核实。** 升级前的译文仍留着这类提示：点“已核对”，
  或重新翻译一次。

### PostgreSQL 扩展

目录模块的迁移会执行 `CREATE EXTENSION IF NOT EXISTS pg_trgm`：目录的型号搜索（`GET /catalog/{type}/items?q=`，
输入 `a100` 能找到 `A-100`，并容许少量错字）用到三元组索引。无论目录模块是否启用，每个实例都会建这个扩展。

- **本目录的 compose 不需要做任何事**：`postgres:18-alpine` 自带 pg_trgm，`bluepax` 用户是数据库的所有者。
- **使用其他 PostgreSQL 服务器**（托管的或自建的）：服务器上必须装有 pg_trgm（Debian、Ubuntu 上是
  `postgresql-contrib` 包；Amazon RDS、Google Cloud SQL、Azure、Supabase、Neon 等托管服务都提供）。它从
  PostgreSQL 13 起是“受信任”的扩展，数据库的所有者不必是超级用户就能创建。如果服务商要求先在控制台里开启扩展
  （Azure：服务器参数 `azure.extensions`），请在升级前开启。
- 扩展建不了时迁移失败，容器不对外服务（见上文），日志里会出现 `pg_trgm`。此时数据库没有任何改动：允许该扩展后
  重新启动即可。
- 恢复备份（下文的 `pg_restore`）会按备份重建扩展；目标服务器要和原服务器一样装有 pg_trgm。

### 目录的地址

启用目录模块后，另有三个路由模板决定目录的地址（设置 → 前台 → 路由模板）：目录类型页 `/{locale}/{type}`、
品类页 `/{locale}/{type}/{category}`、目录项 `/{locale}/{type}/{category}/{slug}`，其中 `{type}` 是目录类型的
key（如 `products`）。把所有路径都交给 `GET /routes/resolve` 的前台（`examples/minimal-site` 就是这样）不必自己
维护地址清单即可提供这些页面；如果网关或 CDN 的规则是逐个列出前台的路径前缀，就要放行各个类型 key，新增或改名
类型后还要再改一次。

目录类型的 key 是保留 slug：页面和文章不能使用它；类型的 key 也不能与页面或文章的 slug、保留 slug、模板里的
固定段相同。改类型 key、改品类 slug、改已发布目录项的 slug 或把目录项移到另一个品类，都会在每个旧地址留下 301；
删除的品类或目录项返回 410。前台可以从 `/routes/resolve` 得到这两种结果，也可以用 `GET /seo/redirects` 取整张表。

## 备份

- **每日备份。** worker 每天在 UTC 03:00（时间在“设置 → 备份”里改，按 UTC 填）做一次全量备份 `/data/backups/daily-<UTC 时间>.dump`。
  保留最近 7 天的每日备份，另保留此前 4 周每周日（UTC）的那份（最多共 11 份；某一周没有周日的备份时，留那一周最后的一份），每次备份成功后删除其余的每日备份。
  失败的备份会重试两次（约 5–10 分钟、10–20 分钟后），失败时不删除任何文件。03:00 时若没有 worker 在运行，
  等 worker 再次运行时补做一次。
- **总开关。** 在“设置 → 备份”点“关闭每日备份”，就不再做每日备份，也不再同步到异地（实例配置
  `backups.enabled: false`）。已有的备份都保留，保留规则不再执行；升级前的备份与“立即备份”照常。关闭期间系统状态
  提示 `disabled`（黄色）。重新开启后 1 分钟内恢复定时，关闭期间的那几天不补做。
- **设置 → 备份**（仅管理员）：总开关、备份时间与保留份数（属于实例配置的 `backups` 一节）、异地备份、下次备份
  时间、worker 心跳、备份文件（下载、删除，是否已同步到异地）、最近 20 次结果（备份与异地同步）及错误信息，以及
  “立即备份”（生成 `manual-…` 备份）。下载备份等于拿走整个数据库：需要 `site.backups` 权限，每次下载都记入操作
  日志。
- 手动备份与迁移前备份不会自动删除。
- 数据库备份不含媒体文件：请自行备份 `uploads` 卷，或开启 R2 镜像（见“Cloudflare R2”）。每日备份还可以加密后
  复制到一个私有的 R2 桶（见“异地备份”）。

查看备份：

```bash
docker compose run --rm --no-deps --entrypoint ls cms -l /data/backups
```

以下命令都在 CMS 的目录里执行。原地恢复某个备份（会替换整个数据库；如果是升级后回退，还要换回备份时运行的镜像）：

```bash
docker compose stop cms
docker compose exec postgres dropdb -U bluepax bluepax
docker compose exec postgres createdb -U bluepax bluepax
docker compose run --rm --no-deps -T --entrypoint cat cms /data/backups/daily-20261129-190000Z.dump \
  | docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner
# 升级后回退时：在 .env 中把 BLUEPAX_IMAGE 改回之前的版本，然后
docker compose up -d
```

在新服务器上，用“设置 → 备份”下载的文件恢复：

1. 建好共用网络（“快速开始”第 1 步），复制 `docker-compose.yml` 与原来的 `.env`（`ENCRYPTION_KEY` 必须相同，否则读不出
   加密保存的凭据；`APP_SECRET` 相同则会话与签名链接继续有效）。
2. `docker compose up -d postgres`，再把文件恢复到空数据库：

   ```bash
   docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner < daily-20261129-190000Z.dump
   ```

3. 把媒体文件放回 `uploads` 卷。备份用（在原服务器上）：

   ```bash
   docker compose run --rm --no-deps -T --entrypoint tar cms -c -C /data/uploads . > uploads.tar
   ```

   放回用：

   ```bash
   docker compose run --rm --no-deps -T --entrypoint tar cms -x -C /data/uploads < uploads.tar
   ```

4. `docker compose up -d`，再启动网关（“快速开始”第 3 步）。实例从备份时的状态继续运行，不会出现初始化向导。“设置 → 备份”会把生成这份备份的
   那一次显示为“进行中”，直到任务超时（4 小时）后显示为“失败”，原因是 `interrupted: …`（被中断）；worker 一栏在最初约 90 秒内还会列出原实例的
   worker（它的登记也在备份里），连续三个心跳周期没有心跳后自动视为离线。这两处都不影响新实例运行。

正式依赖之前先演练一次（规范第 23 章：发版前做恢复演练）。

### 异地备份

开启异地备份后，每次每日备份成功，worker 都会把它加密，复制到一个单独的私有 R2 桶。桶里按与本地相同的保留规则
保留（本地规则不再保留的，桶里也删掉）；手动备份与升级前的备份只留在本地。默认关闭。

1. 在 Cloudflare 控制台为备份再建一个 R2 bucket，例如 `example-backups`。保持私有：不要绑自定义域名，也不要开
   `r2.dev` 访问。不能用媒体的桶（两边的设置都会拒绝）。是否给它加对象锁定或生命周期规则由你决定；被锁定规则
   留住的副本会显示为“没能从 R2 删除”，下次同步再删。
2. 创建一个 R2 API Token，权限选“对象读和写”，只授权这个桶。
3. 在 CMS 的“设置 → 备份 → 异地备份”中填写 Account ID（媒体已接入 R2 时，可点“使用媒体 R2 的 Account ID”
   带入）、管辖区、Access Key ID、Secret 和 Bucket，保存后点“测试连接”（在 `_bluepax/connection-test/` 下写入、
   读回、列出并删除一个测试文件）。再点“开启异地备份”：第一次同步会从新到旧复制备份目录里保留的每日备份。

- 每份副本名为 `<备份文件名>.enc`，用 AES-256-GCM 加密，密钥由 `ENCRYPTION_KEY` 经 HKDF-SHA256 派生。文件开头
  记着密钥指纹，页面在“密钥指纹”处显示同一个值。没有同一个 `ENCRYPTION_KEY` 就解不开：请在服务器之外另存一份。
- 何时同步：每日备份成功后、开启时、开启状态下测试通过时，以及点“立即同步”时。每次同步上传桶里没有（或大小不
  对）的保留中的每日备份，并删除规则不再保留的副本。上传失败会重试 4 次，间隔从 5 分钟到 1 小时。
- 设置改过后要重新测试，通过之前同步暂停。换了 Bucket，下一次同步会把副本传到新桶，旧桶保持原样。“停用异地备份”
  只停止同步，副本都保留；停用后才能移除设置。
- 凭证用 `ENCRYPTION_KEY` 加密保存，不属于实例配置，也不随导出。系统状态的 `offsite` 一项按桶里最新的副本判断：
  超过 26 小时为黄色，超过 50 小时为红色。

### 从异地备份恢复

镜像里带一个小命令 `node build/cli/offsite.js`，用来列出、下载并解密副本。新服务器上还没有数据库，读不到桶的
凭证，所以凭证只在运行这条命令时提供，不会保存。只有“对象读”权限的 Token 也够用。先在 shell 里设好（Secret
不回显）：

```bash
export BLUEPAX_OFFSITE_ACCOUNT_ID=<account id> BLUEPAX_OFFSITE_BUCKET=example-backups
export BLUEPAX_OFFSITE_ACCESS_KEY_ID=<access key id>
read -rs BLUEPAX_OFFSITE_SECRET_ACCESS_KEY && export BLUEPAX_OFFSITE_SECRET_ACCESS_KEY
```

（欧盟或 FedRAMP 管辖区的桶另设 `BLUEPAX_OFFSITE_JURISDICTION=eu` 或 `fedramp`。）在新服务器上：

1. 建好共用网络（“快速开始”第 1 步），复制 `docker-compose.yml` 与原来的 `.env`（`ENCRYPTION_KEY` 必须相同：它既解密
   副本，也解密保存的凭据）。
2. 核对密钥并列出副本：

   ```bash
   docker compose run --rm --no-deps cms node build/cli/offsite.js key-id
   docker compose run --rm --no-deps -e BLUEPAX_OFFSITE_ACCOUNT_ID -e BLUEPAX_OFFSITE_BUCKET \
     -e BLUEPAX_OFFSITE_ACCESS_KEY_ID -e BLUEPAX_OFFSITE_SECRET_ACCESS_KEY \
     cms node build/cli/offsite.js list
   ```

   指纹必须与“设置 → 备份”里显示的一致；`ENCRYPTION_KEY` 不同会被拒绝。

3. 把最新的副本（或指定文件名）下载并解密到 `backups` 卷。整个文件校验通过后才使用正式文件名，已有同名文件时
   不会覆盖：

   ```bash
   docker compose run --rm --no-deps -e BLUEPAX_OFFSITE_ACCOUNT_ID -e BLUEPAX_OFFSITE_BUCKET \
     -e BLUEPAX_OFFSITE_ACCESS_KEY_ID -e BLUEPAX_OFFSITE_SECRET_ACCESS_KEY \
     cms node build/cli/offsite.js download latest
   ```

4. `docker compose up -d postgres`，再把它恢复到空数据库：

   ```bash
   docker compose run --rm --no-deps -T --entrypoint cat cms /data/backups/daily-20261129-190000Z.dump \
     | docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner
   ```

5. `docker compose up -d`。实例从备份时的状态继续运行（上文“在新服务器上”的说明同样适用），异地备份的设置也在。
   它对桶里情况的记录停在备份那一刻：在“设置 → 备份”点“立即同步”，页面与系统状态就会重新列出桶里的副本。下载下来
   的文件大小一致，不会重复上传。
6. 媒体：如果原实例开着 R2 镜像，恢复出的数据库里有 R2 设置，镜像仍是开启状态。打开“媒体库 → 存储设置 → 存储
   状态”，点“全量校验”：空的 `uploads` 卷里缺的文件都会从 R2 取回，并按 SHA-256 核对（见“全量校验”）。备份之后
   才上传的媒体不在恢复后的媒体库里，它们在 R2 上的对象会被计为未知对象，不会删除。没开过镜像的，请用你自己备份
   的 `uploads` 卷恢复。

用别的方式（Cloudflare 控制台、rclone）下载的副本，用 `node build/cli/offsite.js decrypt <文件.enc> <文件.dump>`
解密（把所在目录挂进容器）。原地恢复时，用 `download` 把文件放进 `/data/backups` 后，步骤与上文本地备份相同。

## 邮件（SMTP）

在“设置 → 邮件”（仅管理员）填写 SMTP。CMS 用它发送重置密码的链接与密码修改提醒。不填也能正常使用：登录页没有“忘记
密码”，忘记密码由管理员在“用户”里重置。

1. 从邮件服务商取得服务器地址、端口、加密方式、用户名与密码。很多邮箱要用单独的“授权码”或“应用专用密码”，不是登录
   邮箱的密码。端口 587 一般选 STARTTLS，465 选 TLS。“不加密”只用于同一内网里的中继。
2. 发件地址通常要与登录的邮箱一致，或属于服务商已验证的域名。为这个域名设好 SPF 与 DKIM，否则容易进垃圾邮件。
   另外给它发布一条 DMARC 记录（`_dmarc.<域名>` 上的 TXT 记录）：大的邮箱服务商会拒收没有 DMARC 的域名发来的信，
   或把它放进垃圾邮件。先用 `v=DMARC1; p=none; rua=mailto:<你会看的邮箱>`，只收报告、不影响投递；等报告显示你的信
   能以发件域名通过 SPF 或 DKIM（对齐）之后，再改成 `p=quarantine` 或 `p=reject`。具体的记录以邮件服务商的文档为准。
3. 保存后点“发送测试邮件”，页面会直接显示结果与原因。

- 邮件由 worker 发送。服务器要能连到 SMTP 端口：不少云服务商默认封 25 端口，请用 587 或 465。只开 `web` 角色的进程
  只发测试邮件。
- 服务器证书必须有效。内部中继用自建 CA 的，把 CA 证书挂进容器，并用 `NODE_EXTRA_CA_CERTS` 指向它。
- 暂时的失败会自动重试 8 次（约 2–4 小时）；密码错误、地址被拒这类不会重试。“设置 → 邮件”里的发信记录保留 90 天，
  失败的可以重发；最近 24 小时有失败时，系统状态的“邮件”一项会提示。
- 重置链接以 `ORIGIN` 开头，所以 `ORIGIN` 必须是用户打得开的地址。链接 30 分钟内有效，只能用一次。反向代理的访问日志会
  记下链接，请不要公开这些日志。
- 申请重置按访客 IP 限制次数。前面有反向代理时，请照“网关”一节让 CMS 得到真实的访客 IP。
- 更换 `ENCRYPTION_KEY` 后要重新填写 SMTP 密码。更换 `APP_SECRET` 后，还没用的重置链接全部失效。

## 询盘

询盘模块开启后（企业预设默认开启，或在“设置 → 模块”里开）：

1. 在“接入与 API”生成表单 Key，放进前台服务器的环境变量。它只显示一次，而且只有一把：更换后旧的立即失效，要马上改前台。
2. 业务类型、自定义字段、固定字段与同一访客的次数限制在“询盘”里设置（仅管理员）。
3. 前台必须转交访客的 IP，取法与 CMS 相同（见“访客地址与 Cloudflare”）。没有它，CMS 会拒绝这条询盘；传成前台
   服务器自己的地址，所有访客就会共用一份次数限制。`@bluepax/cms-client` 的 `createClientAddressResolver` 就是做这件事的，
   `examples/minimal-site` 用的是它：地址段向 CMS 取，前台是否经过 Cloudflare 同样自动判断。
4. 配好“设置 → 邮件”，再到“询盘 → 归属与通知”决定哪种询盘通知谁。没有配置 SMTP 时询盘照收，但没有人收到邮件。

- 从上到下第一条匹配的规则生效，其余的用默认规则。收件人只填邮箱，与后台账号无关。新实例一开始没有人：在默认规则里填好
  邮箱之前，询盘只保存、不通知，询盘列表上一直有提醒。升级时，原来会收到通知的人会写成邮箱。
- 邮件由 worker 发送，邮件服务器连不上时会重试。“设置 → 邮件”里有发信记录，管理员在询盘详情里能看到这一条的邮件。直接回复
  邮件就是回复访客。邮件服务器出过故障或设置填错时，改好后在那里点“重发全部失败的”：按原来的收件地址，排在新邮件后面逐步发出。
- Cloudflare Turnstile 可选：在“询盘 → 表单设置”填站点密钥与私钥。CMS 要能连到 `https://challenges.cloudflare.com`；连不上时
  照常收下询盘，并标记“未经人机验证”。
- 私钥用 `ENCRYPTION_KEY` 加密保存，不在导出的配置里。更换 `ENCRYPTION_KEY` 后，或用配置重建实例后，要重新填写。
- 询盘连同访客 IP 与浏览器信息一直保存，直到有人删除。被隐藏字段拦下的机器提交标为垃圾，不发邮件，30 天后删除；
  其中有误判的，把状态改成别的：这时发出通知邮件（只发一次），并一直保留。已删除的询盘仍在旧备份里，直到
  那些备份过期。

### 询盘推送

除了邮件，“询盘 → 推送”（仅管理员）还能把每条新询盘发到最多 10 个地址：飞书、钉钉、Slack 的群机器人，企业微信的消息推送（原“群机器人”），或您自己的系统
（“通用 JSON”）。每个启用的地址都收到询盘的完整内容；访客的 IP 与浏览器信息从不发出。推送由 worker 在单独的队列里发送，
一个地址慢不会拖慢其他地址、邮件和前台 Webhook。

- **飞书：**在群里“设置 → 群机器人 → 添加机器人 → 自定义机器人”，复制 Webhook 地址
  （`https://open.feishu.cn/open-apis/bot/v2/hook/…`；Lark 是 `open.larksuite.com`）。安全设置里或者开“签名校验”并把密钥
  填进 CMS，或者用“自定义关键词”，关键词设为 `询盘`（后台默认语言是英文时设为 `inquiry`）。如果设了 IP 白名单，要包含服务器的
  出口地址。
- **钉钉：**在群里“设置 → 机器人 → 添加机器人 → 自定义”，复制 Webhook 地址
  （`https://oapi.dingtalk.com/robot/send?access_token=…`）。安全设置选“加签”并填入密钥（`SEC` 开头），或选“自定义关键词”，
  设为 `询盘` / `inquiry`。钉钉每个机器人每分钟最多 20 条，超过后限流 10 分钟；CMS 会稍后重试。
- **企业微信：**在群的设置里添加“消息推送”（原“群机器人”；不是左侧栏的“智能机器人”），复制 Webhook 地址（`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…`）。没有
  另外的密钥：地址里的 key 就是密钥。超过 2048 字节的内容会截断，完整内容在后台。
- **Slack：**在 api.slack.com 建一个 App，打开“Incoming Webhooks”，为频道添加 Webhook，复制地址
  （`https://hooks.slack.com/services/…`）。
- **通用 JSON：**CMS 生成签名密钥，只显示一次。推送带与前台 Webhook 相同的请求头和签名（用 `@bluepax/cms-client` 的
  `verifyWebhook()` 验证），事件为 `inquiry.created`，询盘内容在 `inquiry` 里。内网地址默认拒绝，打开“允许内网地址”后才发。

四种机器人只接受各平台自己的 `https` 地址。地址与密钥用 `ENCRYPTION_KEY` 加密保存，界面上只显示遮掩后的样子，也不在导出的配置
里：更换 `ENCRYPTION_KEY` 后、或用配置重建实例后，要重新填写。CMS 要能连到平台主机的 443 端口。

“发送测试消息”立即发一条不含询盘内容的消息并显示结果。推送失败时会间隔逐次拉长、最多重试 8 次，但回答表明重试无用时（签名不对、缺关键词、
机器人已删除）不再重试；失败会在推送页、询盘列表和系统状态里标出，可以在推送记录里重发（记录保留 30 天）。停用或删除地址后，
它还在等待的推送停止。重发时发送询盘当时的内容；已删除的询盘不再发送。

## 看板

看板（`insights` 模块，1.1 起）在后台给出 SEO、GEO 两个页签，共十个面板（技术健康是 SEO 页签里的一个面板），管理员
另有“设置”页签；后台首页另有搜索摘要、转化摘要与热门文章三张卡片。它是可选模块：

- **用 1.1 新装的实例**按预设开启。**从 1.0 升级上来的实例默认关闭**：升级不改变原来的界面与权限。要用时由管理员在
  “设置 → 模块”里开启；第一次开启时，编辑角色得到“查看看板”的权限，看板的设置始终只有管理员能改。升级时还会
  发生什么，见“[从 1.0 升到 1.1](#从-10-升到-11)”。
- 不接任何外部数据源也能用：内容体检、内容就绪度、技术健康、AI 爬虫访问与 301 命中都只用实例自己的数据。其余
  面板各自需要一个数据源，见后面四节；没接的面板写明“还没有接入”，不影响别的面板。
- 看板只读实例里已有的数据。外部数据由 worker 每天取回一次，打开看板时不会去问 Google 或任何引擎；所以没有
  worker 在运行时，面板的数字不会更新。
- 关闭模块后，菜单、首页卡片、每天的同步与监测、爬虫访问的记录全部停止，已有的数据保留，再开启时接着用。
- 看板的设置里，默认国家、AI 引荐来源、竞品词、监测频率与费用上限属于实例配置，随配置导出；各种密钥不导出。

内容体检每天 UTC 3:00 扫描一遍全部在线内容，也可以在面板上点“立即重新扫描”；它只读数据库，不访问前台。

**AI 爬虫访问**的数字来自前台：前台用 SDK 识别爬虫的请求并上报，CMS 再核对它是不是真的来自那家运营方（接法见
[前台接入指南](../docs/frontend-integration.zh-CN.md)）。部署时要注意：

- 网关要按[访客地址与 Cloudflare](#访客地址与-cloudflare)一节把访客的真实地址交给前台，否则前台看到的是网关的
  地址，访问全部算“未核验”。
- 核验用运营方公布的地址段，或反向 DNS。地址段随版本带一份，worker 每天再从运营方的网站读一次（`openai.com`、
  `claude.com`、`www.perplexity.ai`、`developers.google.com`、`search.developer.apple.com`、`duckduckgo.com`、
  `mistral.ai`、`index.commoncrawl.org`、`amzndevresources.com`、`search.brave.com`、`www.kimi.ai`、`hy.tencent.com`，
  都是 443 端口）。360Spider 与 Bytespider 的地址段官方只写在网页上，随版本带一份，不再读取。读不到时沿用上一份或
  随版本带的那份，不影响统计；“SEO → 爬虫”里能看到每个爬虫的地址段来自哪里与最近一次失败的原因，也可以点“立即更新地址段”。
- 反向 DNS（例如 Bingbot）要求服务器能做 DNS 反查；查不到的访问算未核验。
- 访问计数保留 400 天，明细保留 30 天。

位于中国大陆的服务器一般连不到 Google，也连不到 DeepSeek 以外的几个引擎，对应的面板不会有数据，其余面板照常；看板不支持为这些请求
单独设代理。

## 看板的数据源：Google 账号授权

看板（`insights` 模块）读 Google Search Console 与 Google Analytics 4 的数据，两者共用**一次 Google 账号授权**：
管理员在“看板 → 设置”点“用 Google 账号登录”，用一个能读这两处数据的 Google 账号同意，CMS 只申请只读权限（外加这个
账号的邮箱，用来显示是谁授权的）。不接 Google 时，相关的五个面板显示“还没有接入”，看板的其他面板不受影响。

授权要用到一个 **OAuth 客户端**，由你在自己的 Google Cloud 项目里建（免费）。CMS 不自带公用的客户端：读取网站数据的
权限属于敏感权限，公用的客户端要通过 Google 的应用验证，而且所有站点会挤在同一份配额里。

**为什么不用服务账号。** 读这两处数据的另一种常见做法是建一个服务账号、把它的邮箱加为 Search Console 与 GA4 的用户。2026 年 4 月下旬起，
新建的服务账号在这两处常常加不进去，界面报“找不到这个邮箱”；Google 的产品专家在帮助论坛确认过这是 Google 一侧的
故障（[一](https://support.google.com/webmasters/thread/429020059)、
[二](https://support.google.com/webmasters/thread/429294699)、
[三](https://support.google.com/webmasters/thread/440146857)）。6 月前后一度恢复，2026-12-20 前后又有
[新的帖子](https://support.google.com/webmasters/thread/482190528)说它再次出现，到 2026-12-26 仍有人报告失败。我们
没有找到 Google 的正式公告，也无从知道它什么时候修好，所以 CMS 用账号授权，不支持服务账号。

### 在 Google Cloud 里准备（约十五分钟）

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，选一个项目或新建一个。
2. “API 和服务 → 库”里搜索并**启用**两个 API：**Google Search Console API** 与 **Google Analytics Data API**
   （只接其中一个数据源时只启用对应的那个）。
3. 打开“Google Auth Platform”（旧界面叫“OAuth 权限请求页面”）。中文界面左侧的菜单是“品牌塑造”“目标对象”“客户端”
   “数据访问”“验证中心”（英文界面是 Branding、Audience、Clients、Data Access、Verification Center）。先在“品牌塑造”里
   填应用名称与用户支持邮箱，**并把“应用首页”与“应用隐私权政策链接”也填上**：这两项没有星号，但不填的话第 5 步的
   “发布应用”按钮是灰的。两个网址都要在同一页“已获授权的网域”所填的域名之下（填你自己网站的首页与隐私政策页即可）。
   **不要上传应用徽标**：传了徽标，Google 会要求提交应用验证。“目标对象”选**外部**；项目属于某个 Google Workspace
   组织、并且只让本组织的账号授权时可以选“内部”。
4. “数据访问 → 添加或移除范围”，加上两个只读范围：`https://www.googleapis.com/auth/webmasters.readonly` 与
   `https://www.googleapis.com/auth/analytics.readonly`。
5. “目标对象”里点**“发布应用”**，把发布状态从“测试”改成**“正式版”**。这一步不能省：停在“测试”状态的应用，授权
   **7 天后自动失效**，看板每周都会停一次。确认框会提到“请求了敏感范围则需要提交验证”：不提交验证也能发布，直接
   确认即可。按钮是灰的时候，把鼠标移上去会看到原因，一般是上一步的首页或隐私权政策网址没有填。
6. “客户端 → 创建客户端”，类型选 **Web 应用**。“已获授权的重定向 URI”里填 CMS 设置页显示的**回调地址**，原样复制
   （形如 `https://你的后台域名/insights/settings/google/callback`）。
7. 创建后记下**客户端 ID** 与**客户端密钥**。密钥只在创建时完整显示一次，请当场保存。

几点说明：

- 回调地址必须是 HTTPS，并且是域名，不能是 IP 地址（`localhost` 例外）。CMS 按环境变量 `ORIGIN` 生成它；后台用 IP
  或 HTTP 访问时设置页会提示无法完成授权。
- 发布为“正式版”而没有提交 Google 验证时，授权时会先看到一页“Google 尚未验证此应用”的提醒：点页面上“前往…（不
  安全）”的链接继续即可（有的账号要先点“高级”才看得到这个链接）。这页提醒是给陌生人的，这里应用是你自己的、数据也是
  你自己的。未验证的应用累计最多 100 个账号授权，这里只有管理员会授权，够用。选“内部”的应用没有这页提醒。
- 接下来的权限页上，两项只读权限是两个可以分别勾选的复选框，默认不一定都勾着：**两项都要勾上**再继续。
- 不需要提交应用验证，也不需要为这些 API 付费。
- 上面的菜单名称与步骤是 2026-12-27 在真实的 Google Cloud 后台里走过一遍的。Google 的界面还会变，对不上时以 Google
  的文档为准：
  [为网络服务器应用使用 OAuth 2.0](https://developers.google.com/identity/protocols/oauth2/web-server)、
  [管理 OAuth 客户端](https://support.google.com/cloud/answer/15549257)、
  [管理应用的受众群体](https://support.google.com/cloud/answer/15549945)。

### 在 CMS 里授权（“看板 → 设置”，仅管理员）

1. 在“Google 账号授权”里填客户端 ID 与客户端密钥，点“保存客户端”。
2. 点“用 Google 账号登录”。浏览器会去 Google：选一个**能读 Search Console 属性与 GA4 媒体资源**的 Google 账号，
   把两项只读权限都勾上，同意。
3. 回到设置页后会显示授权的 Google 账号邮箱、是哪位管理员在什么时候授权的、两项权限各自是否已授予。CMS 随即自动
   测试一次连接。

之后的事：

- 客户端密钥与 Google 发回的授权凭证（刷新令牌）用 `ENCRYPTION_KEY` 加密保存，保存后不再显示，不在导出的配置、日志
  与操作日志里；界面只显示客户端 ID、客户端密钥的末四位与授权账号的邮箱。更换 `ENCRYPTION_KEY` 后、或用配置重建
  实例后，要重新保存客户端并重新授权。
- **授权失效**时同步停下，不会一直重试：设置页写明原因并给出“重新授权”，系统状态的“数据源同步”给出警告，面板继续
  显示已经取回的数据。常见原因：应用还停在“测试”状态（7 天）、授权的账号在
  [Google 账号的第三方访问权限](https://myaccount.google.com/connections)里撤销了它、OAuth 客户端被删除或换了密钥、
  授权的账号被停用。
- 任何管理员都可以点“重新授权”换成自己的 Google 账号（例如原来授权的同事离职）。所选属性与媒体资源新账号仍然能读
  时，已取回的数据保留，同步接着上次继续。
- 授权时少勾了一项权限，对应的数据源会提示“授权时没有勾选这项只读权限，请重新授权并勾选。”，照做即可。
- “断开”会在 Google 那边撤销授权并删除本地保存的凭证；不再同步，已取回的数据保留到过期。更换或移除客户端同样会先
  断开。
- CMS 所在的服务器要能连到 `oauth2.googleapis.com` 的 443 端口（换取与撤销令牌）；管理员的浏览器要能打开
  `accounts.google.com`。

## 看板的数据源：Google Search Console

看板的搜索表现、机会词与收录状态三个面板读 Google Search Console 的数据，用的是上一节的 Google 账号授权。

准备：

1. 上一节的 Google Cloud 项目里已启用 **Google Search Console API**。
2. 授权用的 Google 账号在 [Search Console](https://search.google.com/search-console) 里是站点属性的用户（“设置 →
   用户和权限”里能看到它；所有者、“完整”或“受限”都可以）。只有属性的所有者能添加用户，见
   [管理 Search Console 的所有者、用户和权限](https://support.google.com/webmasters/answer/7687615)。“受限”权限没有
   实测过：它够不够读取收录状态，Google 的文档也没有写明；测试连接通过而“收录状态”一直没有数据时，把权限改成“完整”
   再试。

然后在 CMS 里（“看板 → 设置”，仅管理员）：

1. 授权之后 CMS 已自动测试过连接，“Google Search Console”里会列出这个账号能读的网站属性（网址前缀属性与网域属性；
   Search Console 里的“创作者资料”不是网站，不列出）；也可以再点一次“测试连接”。
2. 选中前台所在的属性并保存。第一次同步随即开始，取回最近 90 天的数据。

之后的事：

- worker 每天同步一次（UTC 5:15），也可以在设置页点“立即同步”。Google 的数据通常比当天晚 2–3 天，CMS 只取定稿的数据，
  所以面板的数字和 Search Console 界面隔几天后看到的基本一致（会差一两个）。取回的数据保留 16 个月。
- 收录状态检查的是 sitemap 列出的地址，每天最多 200 个，轮流进行；地址多的站点要几天才能查完一遍。前台的地址必须在
  所选属性之内，否则只有搜索数据与 sitemap 状态，没有收录状态。
- CMS 所在的服务器要能连到 `oauth2.googleapis.com`、`www.googleapis.com` 与 `searchconsole.googleapis.com` 的 443
  端口。连不上时（例如位于中国大陆的服务器）同步会失败：面板继续显示已经取回的数据，系统状态的“数据源同步”给出警告。
- 同步失败会自动重试 3 次；最近一次失败的原因显示在设置页。超过 60 小时没有成功，系统状态同样警告。授权失效、
  没有权限这类重试也没用的失败不重试，见上一节。
- 重新授权后 CMS 会自动重新测试。改选另一个属性会清空已取回的数据（那是另一个站点的数据）。断开授权后不再同步，
  已取回的数据保留到过期。

## 看板的数据源：Google Analytics 4

看板的“流量与转化”与“AI 引荐流量”两个面板读 Google Analytics 4 的数据，用的是同一次 Google 账号授权，同样只读。
不接这个数据源时，这两个面板显示“还没有接入”，看板的其他面板不受影响。

准备（在 Google 那边做）：

1. 前面那个 Google Cloud 项目里已启用 **Google Analytics Data API**。
2. 授权用的 Google 账号在 [Google Analytics](https://analytics.google.com/) 里对这个媒体资源至少有“查看者”角色
   （“管理”里媒体资源一栏的“访问权限管理”）。
3. 记下**媒体资源 ID**：一串数字，如 `123456789`，在“管理”里媒体资源的详情中。它不是以 `G-` 开头的衡量 ID。
4. 把要算作转化的事件标为**关键事件**（“管理 → 数据显示 → 事件”，点事件旁的星标；需要“编辑者”或更高的角色）：
   提交询盘、点击即时通讯按钮等。面板统计的就是这些。

上面只有媒体资源 ID 的位置在 2026-12-27 实际核对过，其余按 Google 的文档写；Google 的界面会变，对不上时以 Google 的
文档为准：
[添加、修改和删除用户](https://support.google.com/analytics/answer/9305788)、
[关键事件](https://support.google.com/analytics/answer/13128484)、
[Data API 快速入门](https://developers.google.com/analytics/devguides/reporting/data/v1/quickstart)。

然后在 CMS 里（“看板 → 设置”，仅管理员）：

1. Google 账号授权完成（见前面一节）之后，在“Google Analytics 4”里填媒体资源 ID 并保存。
2. 点“测试连接”。通过后第一次同步随即开始，取回最近 90 天的数据。

之后的事：

- worker 每天同步一次（UTC 6:15），也可以点“立即同步”。日期按媒体资源自己的报告时区算，只取到昨天为止；每次重取
  最近 3 天，因为 GA4 的数字在一两天内还会调整。取回的数据保留 16 个月。
- 转化以 GA4 的关键事件为准。用户数不能跨天相加，所以面板给的是日均值。
- AI 引荐指会话来源是某个 AI 助手域名的会话：CMS 自带一份清单（ChatGPT、Perplexity、Gemini、Copilot、Claude 等），
  同一页的“AI 引荐来源”里可以另加自己的域名。清单变了，已经取回的数据随之重新归类。Google 搜索里的 AI 概览与
  AI 模式被 Google 计为自然搜索，无法单列。
- 热门文章是 GA4 报告的页面路径中与在线文章地址相符的那些，所以前台要按 CMS 给的地址上报页面浏览。
- CMS 所在的服务器要能连到 `oauth2.googleapis.com` 与 `analyticsdata.googleapis.com` 的 443 端口。连不上时同步会
  失败，面板继续显示已经取回的数据，系统状态的“数据源同步”给出警告。同步失败会自动重试 3 次；超过 60 小时没有
  成功同样警告。
- 重新授权后 CMS 会自动重新测试。改填另一个媒体资源会清空已取回的 GA4 数据（那是另一个站点的数据）。移除媒体资源
  或断开授权后不再同步，已取回的数据保留到过期。

## 看板的数据源：引用监测的五个引擎

看板 GEO 页签的“引用监测”面板，是定期拿问题库里的问题去问各家 AI 引擎（开启联网搜索），记录回答里有没有提到品牌、
有没有引用本站、提到了哪些竞品。内置五个引擎：OpenAI、Anthropic、Perplexity、Google Gemini、DeepSeek，接一个或几个都可以；
一个都不接时这个面板写明“还没有设置监测引擎”，看板的其他面板不受影响。**这是会花钱的功能**：每次提问都由引擎按
用量计费，费用记在你自己在各家开的账户上。

准备（在各家后台做，只接你要用的）：

| 引擎          | 在哪里建密钥                                                | 要注意的                                                          |
| ------------- | ----------------------------------------------------------- | ----------------------------------------------------------------- |
| OpenAI        | [platform.openai.com](https://platform.openai.com/)         | 账户要有余额；用受限密钥时要允许它调用 Responses API              |
| Anthropic     | [platform.claude.com](https://platform.claude.com/)         | 账户要有余额；组织管理员要在控制台里允许网页搜索工具              |
| Perplexity    | [perplexity.ai](https://www.perplexity.ai/) 账户的 API 设置 | 账户要有余额                                                      |
| Google Gemini | [Google AI Studio](https://aistudio.google.com/)            | 确认密钥所在的项目能用“Google 搜索”这个工具（通常要开通结算）     |
| DeepSeek      | [platform.deepseek.com](https://platform.deepseek.com/)     | 账户要有余额；模型保持内置的 `deepseek-flash`（只有它能联网搜索） |

OpenAI、Google Gemini 与 DeepSeek 三家在 2026-12-27 实际接过：账户里先充值（各 5 美元就够试用），再新建一把密钥，
没有别的要开通的东西；Anthropic 与 Perplexity 没有实测。各家后台里密钥页面的位置与计费方式会变，对不上时以各家的
文档为准。这些密钥与 Google 账号授权无关。1.3 起，已通过测试的引擎（Perplexity 除外）可以在“AI → 供应商”带入、
成为 `ai` 模块（写作、翻译用）的供应商：带入的是密钥的一份副本，之后两边互不影响（见“[AI](#ai)”）。建议给监测单独建
一把密钥，并在各家后台给它设一个消费上限。

然后在 CMS 里（“看板 → 设置”，仅管理员）：

1. “监测引擎”里，展开要用的引擎，粘贴密钥并保存。模型与单价留空就用内置值（框里灰色显示的就是）。
2. 点这个引擎自己的测试按钮（“测试 OpenAI”这一类）。测试只是列出引擎的模型，不产生费用；通过后这个引擎才会被
   提问。
3. “引用监测”里选频率（每周、每两周、每月），填**月度费用上限**（美元）并保存。不填上限，监测不会运行。
4. 需要统计竞品时，在同一张卡片里填竞品词（每行一个，最多 20 个）。品牌词用“设置 → 站点”的那一份。
5. 打开“问题库”（“看板 → GEO → 管理问题库”，编辑也能维护），添加要监测的问题，最多 50 个。问题原样发给引擎，
   用什么语言写就用什么语言问。
6. 可以点“立即监测”马上跑一次，否则等 worker 按频率自己跑。

之后的事：

- worker 每天 UTC 7:15 看一次是否到期：距上一次监测满一个周期（7、14 或 30 天）就把每个启用的问题问一遍每个
  通过测试的引擎。各引擎同时进行，每个引擎一次问一个问题。50 个问题、四五个引擎的一次监测一般要二三十分钟。
- **费用是估算**：按各引擎返回的 token 数、搜索次数和设置页里的单价算（Perplexity 直接返回每次的费用，就用它的）。
  DeepSeek 的联网搜索本身不收费，搜到的内容按输入 token 计；它的价格分时段，内置单价按高峰时段（周一至周五
  UTC 1:00–4:00 与 6:00–10:00）写，其余时段实际只收一半，所以估算不会偏低：工作日的定时监测正落在高峰时段，估算
  与实际相近；周末，或在非高峰时段手动监测时，估算约高一倍。
  模型与价格会变，内置的模型名与单价是 2026-12-24 查到的，请对照各家的价目表在设置页改正。**以各家的账单为准**，
  估算与账单可能有出入。
- **上限怎么起作用**：每次提问前先预留这次提问的最高估算（按 5 次搜索、60,000 个输入 token、4,096 个输出 token
  计，内置单价下每次约 0.02–0.09 美元）；预留后会超过上限就不问，这次监测标为“因费用上限停止”，本月不再运行，
  下个月（UTC 的自然月）恢复，或调高上限后恢复。实际费用一般远低于预留。个别回答的实际估算高于预留额时照实计入，
  所以累计值可能比上限多出这一点差额。
- 提问失败怎么算：被引擎拒绝或连不上的不计费用；超时的按预留额全额计入（引擎可能已经计费）；引擎答了但没有可用
  内容的按它报告的用量计。限速与临时不可用会等 5 秒再试一次；密钥被拒、余额不足、模型不存在时，这个引擎在这次
  监测里不再提问。一次监测不会自动重跑，以免重复花钱。
- 粗略预算：内置模型下一次提问的估算，DeepSeek 不到 0.01 美元，OpenAI 约 0.01 美元，Google Gemini 约 0.04 美元。
  这三个数是 2026-12-27 按真实接口返回的用量、用内置单价算出的估算，不是账单。和账单对照：OpenAI 的账单与估算相当；
  DeepSeek 的实际账单约为估算的一半（内置的是高峰价）；Gemini 的估算是按每次搜索计价算的（它回答一个问题通常搜索
  3 次），而 Google 的用量页看起来按带搜索的请求计，那样实际可能只有估算的约三分之一——它的真实账单在验收时还没有
  出来，没有核对。Anthropic 与 Perplexity 没有实测，按价目估计与 OpenAI 相近。20 个问题、OpenAI 加 Gemini 加
  DeepSeek、每周一次，每月约 5 美元；上限设 15 美元是合适的起点。实际以账单为准。
- CMS 所在的服务器要能连到你所用引擎的 443 端口：`api.openai.com`、`api.anthropic.com`、`api.perplexity.ai`、
  `generativelanguage.googleapis.com`、`api.deepseek.com`。连不上时（例如位于中国大陆的服务器，前四个地址通常都不通；
  DeepSeek 是中国大陆的服务，一般不受此限）提问会失败：
  面板继续显示已有的结果，系统状态的“数据源同步”给出警告。CMS 不支持为这些请求单独设代理。
- 最近一次监测失败或因上限停止时，系统状态的“数据源同步”警告；超过一个周期又 3 天没有完成的监测也会警告。没有
  通过测试的引擎或没有设上限时，这一项不列出。
- 回答原文与引用链接保留 90 天，判定结果与费用保留 490 天。删除问题后，它已有的结果仍计入趋势。
- Google Gemini 给出的引用链接不是原网页的地址，而是 Google 的跳转地址（`vertexaisearch.cloud.google.com/…`），原网站
  的域名写在链接的标题里：CMS 按标题里的域名判断它引用的是哪个站，“被引用最多的域名”也按它统计；点开链接仍会跳到
  原网页。
- 这只是趋势指标：引擎 API 的回答与用户在客户端里看到的不完全一致，同一个问题每次的回答也会不同。Gemini 与 DeepSeek 的搜索
  不能指定国家；其余三家按看板设置里的默认国家提问。DeepSeek 的接口不能要求必须搜索，是否搜索由模型自己决定；
  它搜到的网页可能偏中文站点。
- 密钥用 `ENCRYPTION_KEY` 加密保存，保存后不再显示，也不在导出的配置里；界面只显示末四位。更换 `ENCRYPTION_KEY`
  后、或用配置重建实例后，要重新粘贴并测试。频率、上限与竞品词属于实例配置，随配置导出。

## AI

AI 写作与翻译（`ai` 模块，1.3 起）是可选模块：用 1.3 新装的实例按预设已经开启；从更早版本升级上来的实例默认关闭，
由管理员在“设置 → 模块”开启（见“[从 1.2 升到 1.3](#从-12-升到-13)”）。开启后在“AI → 供应商”接入模型供应商。怎么用——
事实库、提示词、写作、翻译与各项限制——见 [AI 写作与翻译使用说明](../docs/ai.zh-CN.md)。部署时要知道的只有这几件：

- **出站连接。** CMS 从服务器直接调用你登记的供应商地址（只接受公网 HTTPS 地址；端口随你填的地址，
  通常是 443），`web` 与 `worker` 两种角色都会调用。服务器所在的网络连不到这个地址时，测试连接会失败，换一家连得到的
  供应商，或用连得到的兼容接口地址；CMS 不支持为这些请求另设代理。
- **内容会发到供应商。** 每次调用发出提示词、品牌事实库、简报或待翻译的文字。发给谁由你选的供应商决定，请先确认对方的
  数据处理条款与所在地区符合你的要求；图片与文件本身、账号、询盘与访客数据不会发出。
- **费用。** 供应商按用量向你收费。CMS 的费用是估算，按 UTC 自然月累计；“AI → 用量”里可以设月度费用上限（可以不设）。
  与供应商的账单可能有出入，以账单为准；建议同时在供应商那边给这把密钥设消费上限。
- **密钥。** 用 `ENCRYPTION_KEY` 加密存库，不属于实例配置，也不随导出。换了 `ENCRYPTION_KEY` 后，供应商还在，
  给每家重新填写密钥并测试；用配置文件重建实例后，才要重新添加供应商并测试。月度上限、事实库与提示词属于实例配置，随配置
  导出。
- **与引用监测的关系。** 看板开启时，看板里已通过测试的监测引擎（Perplexity 除外）可以在“AI → 供应商”带入成为
  供应商：带入的是密钥的副本，之后两边互不影响，费用与上限也分开算。带入要同时有 AI 与看板的管理权限（`ai.manage`、
  `insights.manage`）。
- **系统状态**多一项“AI 供应商”（模块开启时）：默认模型的供应商没通过测试、最近一次调用被拒、或本月已到上限时警告。
- **没有自动发布。** AI 写入的内容都是草稿，要有发布权限的人点“已审核”才能发布。

## Cloudflare R2

媒体文件始终存放在 `uploads` 卷里，这份是主副本。Cloudflare R2 在 Cloudflare 上再放一份：媒体经 R2 的公开域名
分发；备份的异地副本放在另一个单独的桶里（见“异地备份”）。“媒体库 → 存储设置”（仅管理员）提供 R2 的接入、连接
测试、镜像、切换分发源与全量校验。

1. 在 Cloudflare 控制台为媒体建一个 R2 bucket，例如 `example-media`。只有确实需要时才选欧盟或 FedRAMP 管辖区，
   CMS 里要填同一个管辖区。
2. 给 bucket 绑定自定义域名（bucket 设置里的“自定义域”），例如 `media.example.com`。`r2.dev` 子域名有限速，
   只适合开发。
3. R2 上的文件和网站一样可以被搜索引擎收录：Cloudflare 里**不要**有给这个域名设置 `X-Robots-Tag: noindex` 的规则。
   只有“SEO → Robots 规则”的“允许搜索引擎索引”关闭时，才为该域名加一条响应头转换规则，设置 `X-Robots-Tag: noindex`。
   R2 上的这个响应头 CMS 管不到；域名与开关不一致时，连接测试会通过但给出警告。这个域名的 `robots.txt` 也不归 CMS 管：
   给网站禁止的 AI 爬虫，要在 Cloudflare 里另外拦截。
4. 创建一个 R2 API Token，权限为“对象读和写”，只允许访问这个 bucket。记下 Access Key ID 与 Secret Access Key
   （Secret 只显示一次）。
5. 在 CMS 的“媒体库 → 存储设置 → Cloudflare R2”填写 Account ID（在 R2 概览页）、管辖区、Access Key ID、Secret、
   Bucket 和公开域名（`https://media.example.com`），保存后点“测试连接”。测试会在 `_bluepax/connection-test/`
   下写入一个小文件，读回，经公开域名访问，再删除，并逐步显示结果。

Access Key ID 与 Secret 用 `ENCRYPTION_KEY` 加密保存（这个密钥要和备份一起保管），不属于实例配置，也不会被导出。
设置每次改动后都要重新测试；只有当前这套设置测试没有失败时才能启用镜像。CMS 需要能经 HTTPS 访问
`<account id>.r2.cloudflarestorage.com`（其他管辖区为 `<account id>.eu.…` 或 `<account id>.fedramp.…`）和公开域名，
公开域名必须解析到公网地址。

### 镜像

测试通过后，在同一张卡片里点“启用镜像”：

- worker 在后台把已有文件（回填）、之后上传的文件与生成的衍生图复制到 R2，替换与删除也同步到 R2。“存储设置”页的
  “存储状态”显示本地与 R2 的文件数和占用空间、待同步数、失败数、回填进度与失败项；系统状态（“关于”页与
  Management API）的“存储同步”一项报告暂停、失败与长时间没有进展。
- R2 暂时不可用时上传照常成功（本地是主副本）。同步按退避重试约 3 小时，之后记为失败；失败项每天自动重试一次
  （本地文件缺失的除外），也可以在“存储状态”里点“重试失败项”。
- R2 上的对象带 `Cache-Control`（按缓存天数；改了天数后 worker 会重写已有对象的响应头）。已经缓存在 Cloudflare
  边缘与浏览器里的副本仍按旧的天数到期；要让边缘马上用新的响应头，请在 Cloudflare 清除这个域名的缓存（“缓存 →
  配置 → 清除缓存”），浏览器里的副本只能等它到期。SVG 带
  `Content-Disposition: attachment`，直接打开 R2 上的 SVG 地址时会下载而不是显示；上传时还会去掉脚本、事件与外部
  引用。可选：为 R2 域名再加一条响应头转换规则，当 URI 路径以 `.svg` 结尾时设置
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`，与本地文件路由
  的做法一致。
- 镜像开启时不能移除 R2 设置，也不能改 Account ID、管辖区或 Bucket。改 Access Key ID、Secret 或公开域名后同步
  暂停，重新测试通过后自动继续（分发源为 R2 时公开域名不能改）。要换 Bucket：先停用镜像，改设置并测试，再启用；所有文件会重新上传到新 Bucket，
  旧 Bucket 里的文件需要自行清理。
- 停用镜像不删除 R2 上的文件，也不丢失同步记录；之后用同一个 Bucket 再次启用时，只补传停用期间的变化。
- 导出的实例配置里 `storage.mode` 为 `mirror`（分发源为 R2 时 `storage.origin` 为 `r2`）。用它初始化新实例时
  两者仍从 `local` 开始：R2 凭证不在配置里，需要在新实例上重新接入。

### 分发源

“分发源”卡片决定 Delivery API 返回的媒体 URL 指向哪里：本服务器（`https://<cms>/uploads/…`，默认）或 R2 的
公开域名。

- 镜像开启、没有暂停且回填完成后才能切到 R2。想确认 R2 上的文件完整无误，可以先做一次全量校验（见下文）；
  失败项不阻止切换。
- 分发源为 R2 时，在 R2 上已同步的文件给 R2 地址；待同步或失败的文件（例如同步暂停期间上传的）在同步完成前
  仍给本地地址。SVG 一律给本地地址：本服务器会给它加严格的 Content-Security-Policy。后台始终显示本地地址。
- 每次切换都发 `media.origin_changed` Webhook（`allPaths: true`），让前台全量刷新，并记入操作日志。
  `GET /site` 返回 `mediaOrigin`：当前分发源，以及 `localBaseUrl` 与 `r2BaseUrl`。前台的 Content-Security-Policy
  要同时允许两者，因为还没上 R2 的文件仍从本服务器提供；示例前台已经这样做。
- 随时可以切回本服务器；停用镜像时也会自动切回。要改公开域名，请先切回本服务器；改 Access Key ID 或 Secret
  只会暂停同步，已同步的文件照常从 R2 分发。

### 全量校验

“存储状态”里的“全量校验”逐个比对 `uploads` 卷里的文件与它在 R2 上的副本，由 worker 在后台运行，页面上显示进度：

- 先列出 bucket，再读取每个本地文件（大小与 SHA-256），并核对 R2 上副本的大小与 `x-amz-meta-sha256`。
- R2 上缺失或不一致的副本交回镜像重新上传。本地缺失或损坏的文件从 R2 取回，写入前后都按 SHA-256 核对。两端
  都坏的文件连同媒体一起列出，请替换或删除这个媒体；在之后某次校验不再发现之前，系统状态一直给出警告
  （`verify_unrecoverable`）。
- R2 上媒体库不认识的对象（旧 Bucket 的文件、手动上传的文件）只计数并列出前 50 个，不会删除。
- 需要镜像已开启且没有暂停；同一时间只有一次。10 分钟没有进展的一次（例如 worker 停了）视为中断，可以重新开始；
  一次最多运行 4 小时。保留最近 20 次。

### 前台源站检查

“存储设置”里的“前台源站检查”告诉你前台的媒体实际来自哪里。worker 在后台读取前台页面，提取其中的媒体地址并
逐个发送 `HEAD`：

- 默认检查每种内容语言的首页，以及最近发布或更新的 5 条页面与文章（最多 10 页）；也可以自己填最多 20 个地址或
  路径，须与前台基础 URL 同源。同源的跳转最多跟随 3 次，每页最多读 2 MB；页面里的脚本不会执行，引用的资源也不
  会加载。
- 媒体地址指图片、`source`、视频、音频、图标与分享图（`og:image`、`twitter:image`），不论指向哪里；另外，链接或
  JSON-LD 中以本服务器 `/uploads/` 或 R2 公开域名开头的值也算。每次最多检查 500 个地址。
- 本服务器与 R2 上的地址逐个与接口此刻会给出的一端比较（分发源为 R2 时：已同步的文件在 R2，SVG 与尚未同步的
  文件在本服务器）。“与设置不一致”表示前台用的是另一端，例如切换前缓存的地址；“已失效”表示媒体库已经没有这个
  文件；“无法访问”表示响应不是 2xx（跳转也算）、超时或连接被拒。
- 其他域名的地址只列出，不判断。前台或 CDN 代理本服务器的文件时，响应带 `X-BluePax-Origin: local`，计为“本服务器
  （经代理）”。
- 报告里记下每个地址的部分响应头（如 `server`、`cache-control`、`cf-cache-status`）。Cloudflare 对 `HEAD` 一律
  回答 `cf-cache-status: DYNAMIC`，文件已在边缘缓存时也一样（`GET` 才显示 `HIT`）：这个头只能说明地址经过
  Cloudflare，不能说明是否命中缓存。
- 出站请求与 Webhook 用同样的防护。前台、CMS 或 R2 在本机或内网时（测试时常见），要在“接入与 API”的 Webhook
  卡片打开“允许内网地址”。
- 同一时间只有一次；在后台手动开始，或经 Management API（`POST /api/manage/v1/storage/check`，范围
  `storage:check`；结果见 `GET /api/manage/v1/storage/checks/{id}`）。不会定时运行：需要的话用定时任务调用接口。
  保留最近 20 次，每次都有完整报告。
- 系统状态的“前台源站检查”一项在最近一次检查发现不一致、无法访问或已失效的地址，或者一个页面也没有读到时给出
  警告。切换分发源后旧结果不再计入：前台刷新后请重新检查。

## 角色与单独的 worker

`BLUEPAX_ROLES` 决定进程运行什么：`web,worker`（默认）在一个容器里提供全部功能。负载变大时，用同一镜像另起一个
`BLUEPAX_ROLES=worker` 的容器，并把原容器改为 `web`，后台任务就与网页请求分开执行。两个容器必须挂载同一个
`uploads` 卷和同一个 `backups` 卷（worker 生成衍生图、写入备份文件，web 角色提供访问与下载），所以要在同一台主机
上。只有 worker 角色的容器只响应 `/api/health`（其他路径一律 404）。

在 `docker-compose.yml` 旁边新建 `docker-compose.worker.yml`：

```yaml
services:
  cms:
    environment:
      BLUEPAX_ROLES: web
  worker:
    extends:
      file: docker-compose.yml
      service: cms
    container_name: ${BLUEPAX_CONTAINER_NAME:-bluepax-cms}-worker
    environment:
      BLUEPAX_ROLES: worker
    networks: !override
      - default
```

在 `.env` 里加一行 `COMPOSE_FILE=docker-compose.yml:docker-compose.worker.yml`，再执行 `docker compose up -d`。worker 不接入网关的
网络；`docker compose logs worker` 看它的日志。原地恢复备份时要把两个都停下：`docker compose stop cms worker`。

**`web` 角色只建议开一个容器。** 技术上可以让多个 `web` 容器同时运行：它们共用同一个数据库和同样的卷。但不建议这样
做，本文也不提供这种部署的步骤：

- 限速与并发上限记在每个进程的内存里，各算各的，整个实例的实际上限最多是设定值乘以 `web` 容器数。登录、重置密码、
  Delivery API、Management API（包括搜索同时最多 2 个）、Event API 与询盘提交的限速都是如此。账号锁定存在数据库里，
  不受影响。
- 网关要自己配置怎样把请求分给几个容器，`deploy/gateway/` 里的示例只转发到一个。
- 多个 `web` 容器同时运行没有做过验收。

负载变大时，先把 worker 分出去，再调大 `BLUEPAX_IMAGE_CONCURRENCY`；`worker` 角色可以有多个容器，每个任务只由其中
一个领取。

上传图片的衍生图由 worker 在后台生成：约 480、960、1600 像素宽的 AVIF 与 WebP，1200×630 的 OG 图，以及站点
图标。生成好之前，后台显示“处理中”，接口只返回原文件。`BLUEPAX_IMAGE_CONCURRENCY`（默认 2）设置每个 worker
进程同时处理几张图片；每张图片处理时约占一个 CPU 核心，大照片还要几百 MB 内存。大于 4 时请一并调大
`UV_THREADPOOL_SIZE`（默认 4）。两者都在重启后生效。没有任何 worker 在运行时，新图片会一直等待处理，“系统状态”会提示没有
worker 在运行。

## 健康检查与版本

`GET /api/health` 无需登录，返回状态、版本号、build 号、构建时间与提交 SHA，与后台“关于”页一致。镜像的健康检查
调用的就是它。

```bash
curl -s https://cms.example.com/api/health
```

不经过网关、直接问容器（网关还没有装好，或者想分清是哪一边的问题时），在 CMS 的目录里执行：

```bash
docker compose exec cms wget -qO- http://127.0.0.1:3001/api/health
```

容器健康而网址打不开（例如 502），问题在网关一侧：核对两个容器是否在同一个网络上、转发的容器名是否写对。

## 构建镜像

在仓库根目录：

```bash
docker build -f deploy/Dockerfile -t bluepax-cms:local \
  --build-arg BLUEPAX_BUILD="$(git rev-list --count --first-parent HEAD)" \
  --build-arg BLUEPAX_COMMIT="$(git rev-parse HEAD)" .
```

然后设置 `BLUEPAX_IMAGE=bluepax-cms:local`。已发布的镜像标签：正式版 `X.Y.Z`、`X.Y`、`X` 与 `latest`，beta 为
`X.0.0-beta.N` 与 `beta`，dev 每次合入并通过 CI 后发布 `edge`（只改文档的推送除外）。
