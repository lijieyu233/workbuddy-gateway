# 服务器部署

本地唯一源码：`D:\document\code\my_project\tools\workbuddy-gateway`。

部署位置：`ubuntu@134.175.67.86:/data/docker/workbuddy-gateway`。

管理页为 `http://134.175.67.86/workbuddy-gateway/`，复用现有服务面板的登录会话；API 地址为 `http://134.175.67.86/workbuddy-gateway/v1`，独立使用 Bearer Key。

`workbuddy-gateway.service` 安装到 `/etc/systemd/system/`；`workbuddy-gateway.nginx.conf` 中的 location 块嵌入 `/data/docker/server-panel/nginx.conf` 的 server 块。Nginx 容器 `navi` 通过 `172.20.0.1:57282` 访问宿主机，UFW 仅允许 `navi_default` 对应 Docker 网桥访问这个端口，无需向公网开放 57282。

服务器专用环境变量：

- `WORKBUDDY_GATEWAY_HOME`：持久化账号、密钥、模型设置和日志的目录。
- `WORKBUDDY_GATEWAY_PANEL_AUTH_URL`：现有服务面板的 `/auth/status` 地址。配置后，管理页和全部 `/api/` 路由必须携带有效会话；`/v1/` 保持原有 Bearer 鉴权。
- `WORKBUDDY_GATEWAY_PUBLIC_URL`：外网访问根地址，含部署路径，不含尾部斜线和 `/v1`。用于面板显示接入地址和登录后返回地址。

桌面端无需设置后两个变量，保留原来的本机访问方式。服务器配置 `allowPanelFromLan: true` 以允许 Docker 反代访问，管理接口仍由登录会话保护。

更新前备份部署目录、systemd 单元和 Nginx 配置，备份权限设为仅当前用户可读。只更新源码和部署配置，保留 `.workbuddy-gateway/` 及其中的现有密钥和账号。然后：

```sh
sudo systemctl daemon-reload
sudo systemctl restart workbuddy-gateway
docker exec navi nginx -t
docker exec navi nginx -s reload
systemctl is-active workbuddy-gateway
systemctl is-enabled workbuddy-gateway
```

验收需从外网执行模型目录、流式/非流式聊天和工具调用，并确认未登录无法访问管理接口。旧 `/workbuddy/` 服务独立保留，不替换其路由。

## 2026-11-21 部署记录

- 更新前备份：`/data/backups/workbuddy-gateway/20261121T111321Z`，含原项目与账号数据、Nginx 配置、systemd 单元。
- 自动化测试：81 项通过；另从开发机经公网 80 端口完成模型目录、流式/非流式聊天、含系统提示的工具调用及 Responses 调用，均通过。
- 验收时账号池 1/1 可用，模型目录 56 条；管理页会话鉴权、未登录拒绝、外网地址显示和 HTTP 页面复制地址已验证。
- 服务状态为 active/running，开机启动 enabled，运行 Node.js v24.21.0。旧 WorkBuddy 服务和现有容器未重启。

从本机重复执行公网验收：`node deploy/verify-live.mjs`。脚本通过 SSH 在内存中获取凭据，不输出令牌；会消耗少量模型额度。
