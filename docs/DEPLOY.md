# 安装与维护

本页写给负责服务器的人：安装、配置域名、日常维护、备份和排错。

## 准备工作

- 一台装有 Docker 和 Docker Compose 的服务器，不需要安装 Node.js。
- 对外开放时：一个域名，以及 Nginx 等反向代理和 HTTPS 证书。
- 足够的磁盘空间存放图片，另备一个备份位置。

ImageShow 由三个容器组成：应用本身、PostgreSQL 数据库和 Redis 缓存，Compose 会一起启动它们。

## 首次安装

1. 新建一个部署目录，放入仓库中的 [compose.yaml](../compose.yaml) 和 [.env.example](../.env.example)，然后复制出 `.env`：

   ```bash
   cp .env.example .env
   ```

2. 编辑 `.env`，填写两个不同的强密码：

   ```ini
   DATABASE_PASSWORD=
   ADMIN_USERNAME=admin
   ADMIN_PASSWORD=
   ```

   管理员密码 8–128 位，需同时包含字母和数字。这个账号只在第一次启动时创建，之后修改 `.env` 不会改变它。

   如需在首次启动时限定域名，可提前在部署目录创建 `data/config.json`，写入 `{"site":{"domain":"img.example.com"}}`。应用会补齐其余默认项并校验配置。

3. 启动：

   ```bash
   docker compose pull
   docker compose up -d
   ```

   应用只监听本机的 `127.0.0.1:5518`，需要通过反向代理对外提供服务。

4. 把域名解析到服务器，按[配置域名与 HTTPS](#配置域名与-https)设置反向代理。
5. 打开 `https://img.example.com/admin`，用管理员账号登录，在「设置 → 站点配置」填写主站域名 `img.example.com` 并保存。

> [!TIP]
> **先在本机试用**
>
> 启动后直接访问 `http://127.0.0.1:5518/admin`。以后要绑定域名时，在后台「站点配置」中修改。

## 配置域名与 HTTPS

反向代理把所有请求原样转发给应用即可。以 Nginx 为例：

```nginx
server {
  listen 80;
  server_name img.example.com;
  return 301 https://$host$request_uri;
}

server {
  listen 443 ssl;
  http2 on;
  server_name img.example.com;

  ssl_certificate /etc/nginx/cert/fullchain.pem;
  ssl_certificate_key /etc/nginx/cert/privkey.pem;
  client_max_body_size 256m;

  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 300s;
  proxy_send_timeout 300s;

  location / {
    proxy_pass http://127.0.0.1:5518;
  }
}
```

几点说明：

- `client_max_body_size` 要大于站点允许的上传大小。示例的 256m 足够最大设置（单张图片 200 MiB、清单 128 MiB）。
- 访客 IP 用于登录和随机图的频率限制。示例用 `$remote_addr` 覆盖这两个请求头，不要直接透传访客发来的值。
- 示例使用标准 HTTPS 端口 443。使用其他端口时，主站域名设置和转发的 Host 都必须包含实际端口，并相应调整监听及跳转地址。
- Nginx 也运行在同一 Compose 网络中时，上游可以写成 `http://imageshow:5518`。
- 想让大文件上传边传边处理，可以为 `/api/admin/ingestion/` 单独加一个 location，设置 `proxy_request_buffering off`，其余配置相同。

需要独立图片域名或 CDN 时，见[进阶部署](#进阶部署)。

### 多域名入口

同一实例可以接受多个站点域名，也可以让各域名分别接入不同 CDN 后回源同一服务器。保留「主站域名」，在「附加站点域名」中每行填写一个其他域名；配置文件对应 `site.additional_domains` 数组，例如 `["alternate.example.net"]`。后台保存后对后续请求生效；直接编辑 `data/config.json` 后，需要点击「读取配置文件」或重启应用。

添加配置只会允许应用接收这些域名，**DNS、HTTPS 证书和 Nginx 必须由部署者自行配置，ImageShow 不会自动修改它们**。接入顺序如下：

1. 为每个域名配置 DNS 或 CDN，让它回源到同一台服务器。
2. 自行修改并检查 Nginx 配置：可以在上面两个 `server` 块的 `server_name` 中加入附加域名，也可以为各域名单独创建 `server` 块并转发到同一 ImageShow 上游。HTTPS 证书必须覆盖对应域名；不同证书分别配置到相应的 `server` 块。配置检查通过后重新加载 Nginx。
3. CDN 和 Nginx 回源时保留各自访问域名的 `Host`，不要统一改成主域名或源站地址；应用不使用 `X-Forwarded-Host` 识别站点。非标准端口须包含在站点配置和转发的 Host 中。CDN 前置时，另按可信 CDN 来源配置真实客户端 IP，并由代理覆盖传给应用的客户端 IP 和协议头；未设置独立图片地址时，图片也经各域名自己的 CDN 加载，需同样按[使用 CDN](#使用-cdn)透传 Referer 并按 `Vary: Referer` 缓存。
4. 保存附加站点域名，再分别访问各域名确认页面、登录和图片正常。未加入站点名单或资源配置的域名，在设置了主站域名时返回 404。

各入口共享同一份配置、账号和图片数据，浏览器在各域名下分别登录。已配置的图片公开 URL 和静态资源公开 URL 不随入口切换；未设置独立公开地址时，图片和静态资源使用当前入口的同源路径。从附加域名打开页面时，这些图片和静态资源也通过该附加域名加载。附加站点域名及其子域名的 HTTPS 页面会加入本站防盗链、随机接口限流豁免和嵌入来源判断；只允许精确配置的附加域名作为站点入口，不自动接入其子域名。

多域名入口不会自动按访客地区重定向；需要此功能时在 CDN 或 Nginx 自行配置。不要把本地图片或静态资源专用域名加入站点名单，应用会拒绝这类冲突。

## 日常维护

### 常用命令

在部署目录执行：

```bash
docker compose ps                         # 查看状态
docker compose logs --tail 100 imageshow  # 查看最近日志
docker compose stop imageshow             # 停止应用
docker compose up -d imageshow            # 启动应用
```

修改 `.env` 后，执行 `docker compose up -d` 重新创建容器才会生效。站点设置保存在 `data/config.json`；直接修改这个文件后，在后台「站点配置」点击「读取配置文件」或重启应用。

> [!CAUTION]
> **不要删除数据卷**
>
> 不要用 `docker compose down -v` 停止服务，也不要用 `docker system prune` 之类的命令清理；它们可能删除数据。普通停机用 `stop` 即可。

### 升级

1. 阅读新版本的 [Release 说明](https://github.com/wozsun/ImageShow/releases)，确认是否需要手动处理数据库。
2. [备份](#备份与恢复)。
3. 确认数据库主版本为 PostgreSQL 19。使用更早主版本的部署须先按照 [PostgreSQL 官方迁移说明](https://www.postgresql.org/docs/19/release-19.html#RELEASE-19-MIGRATION)完成数据库迁移，再拉取镜像并重启：

   ```bash
   docker compose pull
   docker compose up -d
   ```

4. 确认容器状态为 `healthy`，登录后台，抽查图片能否打开。

应用启动时只检查已有数据库结构，不会自动修改；检查不通过时应用不会就绪，原因见日志。

#### 从 6.9.x 升级到 6.10.0

备份数据库并停止 `imageshow` 应用容器，保持 PostgreSQL 运行。使用数据库所有者连接到本站数据库，在同一事务中更新账号角色约束。下例适用于按项目 schema 安装的数据库：

```sql
BEGIN;
ALTER TABLE public.admin_account
  DROP CONSTRAINT admin_account_role_check,
  ADD CONSTRAINT admin_account_role_check CHECK (role IN ('super', 'admin', 'image'));
COMMIT;
```

保留超级管理员的唯一索引及已有账号。事务成功后启动 6.10.0。若需要回退，先停应用；旧版只支持 `super` 和 `image`，须先妥善处理升级后新建的 `admin` 账号并恢复旧角色约束，再启动旧镜像。

### 定期检查

- 站点能打开，图片能显示，管理员能登录。
- 服务器剩余磁盘空间。
- 后台「检查」页没有异常。
- 备份按计划完成，并定期试着恢复一次。

## 备份与恢复

### 数据存在哪里

| 部署目录下 | 内容 |
| --- | --- |
| `data/` | 配置文件、本地存储的图片、自定义静态资源、日志、临时文件 |
| `postgres/` | 数据库：图片信息、分类、账号、存储设置 |
| `redis/` | 缓存、登录状态、未完成的上传和导入任务 |

使用云端存储时，那部分图片在服务商处，需要单独备份。只备份图片文件不够：分类、账号和设置都在数据库里。

### 备份步骤

1. 提前通知使用者，让管理员完成正在进行的上传和导入。
2. 停止应用：`docker compose stop imageshow`。
3. 备份数据库（可用 `pg_dump`，或停止数据库容器后复制 `postgres/` 目录）、`data/` 目录和云端存储中的图片；`redis/` 可一并备份。
4. 启动应用，确认一切正常。

### 恢复

- 数据库、配置和图片要来自**同一时间点**的备份，混用会导致图片和记录对不上。
- 最好先在另一个环境恢复，核对图片数量（包括回收站）和图片能否打开，再替换正式环境。
- 永久删除的图片文件，只恢复数据库是找不回来的，必须同时恢复图片文件。
- 手动修改过数据库中的存储设置后，需要重启应用。

Redis 只保存派生和临时数据。即使它的数据丢失，已入库的图片和设置也不受影响，只是管理员需要重新登录，未完成的上传和导入需要重新添加。

## 常见问题

先记下页面提示和发生时间，然后查看状态和日志：

```bash
docker compose ps
docker compose logs --tail 100 imageshow
```

| 现象 | 可能原因与处理 |
| --- | --- |
| 容器不是 `healthy` | 看日志中的错误。镜像给启动留出 30 秒宽限；机器较慢时，在 `compose.yaml` 的 `imageshow` 服务下添加 `healthcheck`，只设置更长的 `start_period`（如 `120s`），其余参数沿用镜像设置 |
| 网页打不开，返回 502 | 应用未启动或代理上游地址写错；确认应用容器在运行、代理指向 `127.0.0.1:5518` |
| 用域名访问返回 404 | 检查访问域名是否在主站或附加站点域名中，以及 CDN / Nginx 是否保留了正确的 Host |
| 提示 `redis_unavailable` | Redis 未运行或连不上。应用刚启动、尚未完成 Redis 校验时，业务请求返回 503；成功启动后 Redis 短暂中断，部分公开浏览仍可用，后台和需要限流的随机图请求需等它恢复。应用会自动重连。Redis 低于 8.8 时也会出现，日志中的 `missing_commands` 列出缺少的命令 |
| 图片显示不出来 | 到后台「检查」页查看存储状态；使用云端存储时确认网络和密钥 |
| 上传大文件失败 | 代理的 `client_max_body_size` 或超时设置太小 |

服务恢复后，再到「检查」页确认数据是否完整。发现文件缺失时，先不要做清理操作，核对备份后再处理。

## 忘记管理员密码

能登录时，在后台「账户」页修改。无法登录时，在服务器上执行：

```bash
docker exec -it imageshow imageshow reset-password <用户名>
```

按提示输入新密码。成功后会清除所有管理员的登录会话。如果提示 Redis 会话清理失败，目标账号的旧会话仍会失效，但其他管理员的会话尚未清除；等 Redis 恢复后重新执行命令。

## 进阶部署

### 使用外部数据库或 Redis

支持 PostgreSQL 19 和 Redis 8.8 及以上的 8.x 版本；Redis 版本过低时业务请求返回 `redis_unavailable`（503），容器健康检查失败，日志列出缺少的命令。一个数据库只能对应一个应用实例。示例：

```bash
docker run -d --name imageshow --restart unless-stopped \
  -p 127.0.0.1:5518:5518 \
  -e TZ=UTC \
  -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD="${ADMIN_PASSWORD:?}" \
  -e DATABASE_HOST=db.example.internal -e DATABASE_NAME=imageshow \
  -e DATABASE_USER=imageshow -e DATABASE_PASSWORD="${DATABASE_PASSWORD:?}" \
  -e REDIS_HOST=redis.example.internal \
  -v /srv/imageshow/data:/app/data \
  wozsun/imageshow:latest
```

- 全部环境变量见[配置参考](CONFIG.md#环境变量)。使用官方 Compose 模板时，在 `.env` 中填写连接信息后重新创建应用容器即可。
- Redis 请给 ImageShow 单独使用一个逻辑库（`REDIS_DB`），不要与其他程序共用。
- 外部 Redis 需要密码时使用 `REDIS_PASSWORD`。
- 数据库账号需要对应用使用的表有 `SELECT`、`INSERT`、`UPDATE`、`DELETE` 权限，初始化空数据库时还需要建表权限。外部 PostgreSQL 需要支持 `client_connection_check_interval`。
- 空数据库会在一个事务中自动初始化。已有数据的数据库只做只读检查，结构调整按 Release 说明处理。额外的表和索引不影响启动；应用会写入的表中，额外列必须允许省略值（允许空值、有默认值或由数据库自动生成），否则启动失败并在日志中报告列名。遇到 `extra columns require values` 时，先备份，在备份副本上调整日志中列出的列并确认新版本能启动，再对正式数据库做同样调整并启动新版本。

### 独立图片与静态资源域名

- 本地存储的图片可以使用独立域名，在「存储管理」中编辑本地存储的「公开 URL」；留空时随当前站点域名访问。独立图片域名只提供三档图片，不提供页面、API 或原图；修改地址不会移动文件。
- 前端静态文件可以使用独立域名，见配置项 [site.assets_base_url](CONFIG.md#静态资源地址)。

这些域名同样需要证书和反向代理，代理到 ImageShow 并保留 Host、完整路径和路径前缀。

### 使用 CDN

CDN 可以加速图片和静态文件，但需要遵守以下规则，否则可能让管理员无法打开原图或让防盗链失效：

- 保留完整的查询参数，遵守应用返回的缓存头，不要强制缓存或改写内容。
- 应用自己负责压缩：保留 `Accept-Encoding`，原样传递编码、长度和缓存相关的响应头。
- 页面 HTML 由应用动态生成，不能交给 CDN 或代理当静态文件托管。
- `/random` 不能缓存。
- 访问统计的上报地址 `/api/collect` 不能缓存；它是 POST 请求，CDN 默认不会缓存，不要为它添加缓存规则。
- 保留应用的 `Access-Control-Allow-Origin` 和 `Access-Control-Expose-Headers`，并允许 `OPTIONS` 预检到达应用；不要重复添加冲突的 CORS 头。随机图和三档公开图片允许匿名跨站读取，具体用法见[随机图 API](api/random.md#跨站读取)。
- 登录、`/random` 和访问统计上报的频率限制按访客 IP 计算。CDN 回源时 `$remote_addr` 是 CDN 节点地址，需要先用 Nginx 的 `set_real_ip_from`（填 CDN 回源地址段）和 `real_ip_header`（填 CDN 提供的访客 IP 请求头）恢复访客 IP，再覆盖 `X-Real-IP` 和 `X-Forwarded-For`。不要让所有访客共用 CDN 节点的 IP，也不要透传访客自己发来的 IP 头。
- 原图 `/images/original/*` 是否允许访客访问由 `site.public_original` 控制，关闭时回源必须透传登录 Cookie，应用才能识别管理员。由本站返回的原图不论开关都按普通图片长期缓存，和三档图片一样按 `Vary: Referer` 区分；源站允许直连时的跳转是 `private`，代理失败后的回退跳转不缓存，CDN 都不存。关闭后，CDN 已缓存的原图（包括管理员打开过的）仍会返回给任何人，只是不会再让本站去取新的原图。修改某张图的原图链接后，需要手动清理该图的 `/images/original/<id>` 缓存。
- 图片防盗链按 Referer 判断：必须透传 Referer，并按 `Vary: Referer` 区分缓存；不支持的 CDN 需要在边缘实现相同规则。

修改站点设置、收紧防盗链或关闭原图公开访问，只影响到达应用的请求；命中已有 CDN 缓存的请求不受影响，应用不会自动清理缓存。如果需要已有缓存也立即失效，再手动清理对应缓存（原图相关的还包括 `/api/images/*`）。另外要注意：

- 已经被下载或缓存在浏览器中的内容无法收回。
- 直接访问 CDN 或云存储源站的请求不经过应用检查。
- 云端存储或独立 CDN 的 small 图片需要允许主站匿名跨域读取，展映页才能正常加载；向其他网站提供三档图片的跨站 fetch 时，对应档位也需要 CORS。公开图片可使用 `Access-Control-Allow-Origin: *`，仍需单独设置该服务的防盗链规则。

### 更换数据目录

先停止应用和数据库，完整复制原目录并保留一份副本，再修改挂载路径。数据库目录只能在数据库停止时复制。不要把空目录挂到已有实例上。

### 清空 Redis

一般不需要。确实要清空时：先停止应用并备份，确认可以丢弃登录状态和未完成的上传、导入任务，核对 Redis 地址和 `REDIS_DB` 后，只对该逻辑库执行 `FLUSHDB`。不要在应用运行时清空或删除部分数据。

### 容器安全选项

镜像会先整理数据目录权限，再以普通用户 `node` 运行应用。如果希望进一步禁止进程提权，可以在 Compose 中为应用加上 `security_opt: ["no-new-privileges:true"]`，说明见 [Docker 文档](https://docs.docker.com/reference/cli/docker/container/run/#optional-security-options---security-opt)。
