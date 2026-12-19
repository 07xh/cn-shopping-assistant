<div align="center">

# CN Shopping Assistant

**面向个人跨平台比价与订单管理的 Cloudflare Workers + D1 后端（V1.4.0）**

[![CI](https://github.com/07xh/cn-shopping-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/07xh/cn-shopping-assistant/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?logo=cloudflareworkers&logoColor=white)

[项目简介](#项目简介) · [核心特性](#核心特性) · [架构与目录结构](#架构与目录结构) · [快速开始](#快速开始) · [安全与使用边界](#安全与使用边界) · [相关文档](#相关文档)

</div>

---

## 项目简介

`CN Shopping Assistant` 是个人跨平台购物比价后端系统，当前 V1.4.0 源码位于 [`backend/`](backend/README.md)，运行目标为 **Cloudflare Workers + D1**。

系统涵盖订单入库与查询、同步状态追踪、消费统计、确定性优惠券计算、标准化商品报价目录（A/B/C SKU 比价），以及受安全类目白名单约束的受限拼多多开放平台搜索与鉴权 Streamable HTTP MCP 端点。

> [!NOTE]
> - 仓库中的商品比价基于**已存储的报价快照**，不包含淘宝 / 京东实时采集适配器。
> - 拼多多开放平台检索仅面向已配置的安全类目白名单，并非全量商城搜索。
> - 如需接入已有私有 ChatGPT Site，需按 [Sites MCP 集成文档](backend/docs/SITES-MCP-INTEGRATION.md) 单独更新并重新发布对应站点源码。

## 核心特性

- **订单与统计 API**：提供存活探针（`/healthz`）、D1 就绪探针（`/readyz`）、幂等批量入库、来源版本保护、顺序游标校验、按条件绑定的 Keyset 分页检索、精确订单详情、同步状态与统计聚合。
- **确定性优惠券计算**：基于纯确定性规则计算满减与券后价。
- **商品报价目录与 A/B/C SKU 比价**：支持带来源归属、域名白名单校验、幂等写入与过期快照保护的商品报价入库，并提供存储快照检索与 A/B/C 同款 SKU 对比。
- **受限多源搜索适配器**：
  - 拼多多开放平台只读推广搜索（`backend/src/pdd.js`，服务端签名 + 安全类目白名单 `electronics` / `computers` / `home_appliances` / `school_supplies`）。
  - 额外内置 eBay（`backend/src/ebay.js`）与源头淘 MCP（`backend/src/yuantoutao-mcp.js`）扩展适配器模块及单元测试。
- **鉴权 Streamable HTTP MCP 端点**：基于 `@modelcontextprotocol/server` 暴露 `POST /mcp`（独立 `READ_TOKEN` / `WRITE_TOKEN` Bearer 鉴权），首个版本对外暴露受类目白名单限制的只读 `search_pdd_products` 工具。
- **契约与测试完备**：随附 OpenAPI 3.1 契约（`backend/openapi.yaml`）、PDD/淘宝/京东样例 Fixture、PowerShell 冒烟脚本、Node.js 单元/集成测试与 Python SQLite Schema 校验。

## 架构与目录结构

```mermaid
flowchart LR
    Client["Client / ChatGPT Sites MCP"] -->|"Bearer READ / WRITE Token"| Worker["Cloudflare Worker (backend/src/index.js)"]
    Worker --> Core["core.js (订单 / 优惠券 / SKU 比价)"]
    Worker --> MCP["mcp.js (POST /mcp Streamable HTTP)"]
    MCP --> Adapters["pdd.js / ebay.js / yuantoutao-mcp.js"]
    Core --> D1["Cloudflare D1 (cn-shopping-db)"]
```

```text
cn-shopping-assistant/
├── .github/workflows/
│   ├── ci.yml                 # Node 22 + Python 3 自动测试
│   └── deploy-worker.yml      # 手动确认触发（输入 DEPLOY）的 D1 迁移、Secret 注入与 Worker 部署
└── backend/
    ├── src/
    │   ├── index.js           # Cloudflare Worker HTTP 路由与鉴权入口
    │   ├── core.js            # 订单入库、分页检索、优惠券计算与报价快照比价
    │   ├── mcp.js             # Streamable HTTP MCP 服务端实现
    │   ├── pdd.js             # 拼多多开放平台受限类目搜索适配器
    │   ├── ebay.js            # eBay 搜索适配器
    │   └── yuantoutao-mcp.js  # 源头淘 MCP 适配器
    ├── migrations/            # D1 数据库迁移（0001_initial.sql, 0002_product_catalog.sql）
    ├── test/                  # Node.js 单元/集成测试与 schema_test.py
    ├── fixtures/              # PDD / 淘宝 / 京东样例入库数据
    ├── scripts/               # smoke-test.ps1 冒烟测试脚本
    ├── docs/                  # 部署、API、产品目录、PDD、MCP 与多源规划文档
    ├── openapi.yaml           # OpenAPI 3.1 接口契约
    ├── wrangler.toml          # Cloudflare Worker & D1 配置模板
    ├── .dev.vars.example      # 本地开发环境变量模板（不含真实凭据）
    └── package.json           # 后端依赖与脚本
```

## 快速开始

### 环境要求

- Node.js `>= 22`
- Python `3.x`（运行 `test/schema_test.py` SQLite 迁移测试）
- （部署时）具备 Worker 与 D1 创建权限的 Cloudflare 账号

### 安装与运行测试

在 `backend/` 目录下执行：

```sh
cd backend
npm install
npm test
```

`npm test` 会依次执行 `node --test test/*.test.js` 与 `python test/schema_test.py`，与 GitHub Actions `CI` 工作流保持一致。

### 本地开发与部署脚本

在 `backend/` 目录下可使用以下脚本（本地环境变量请参考 [`.dev.vars.example`](backend/.dev.vars.example) 配置）：

```sh
npm run db:local   # 在本地 D1 应用迁移
npm run dev        # 启动 wrangler dev 本地开发服务
npm run db:remote  # 向远端 D1 应用迁移
npm run deploy     # 部署 Cloudflare Worker
```

生产环境也可通过 GitHub Actions 手动触发 `.github/workflows/deploy-worker.yml`（需在 `confirm` 输入框中显式填写 `DEPLOY`）完成 Secret 同步、远端 D1 迁移、Worker 部署及 `/healthz`、`/readyz`、`/mcp` 冒烟校验。

## 安全与使用边界

- **无账号登录与凭据采集**：不采集电商账号密码、Cookie 或个人隐私登录态。
- **严禁提交敏感信息**：切勿提交真实 API Key、Access Token、Cookie、账号凭据或生产 `.dev.vars` 文件；仅使用 [`.dev.vars.example`](backend/.dev.vars.example) 作为模板，生产密钥必须通过 Cloudflare Worker Secrets 绑定。
- **最小权限令牌**：读/写接口采用独立的 `READ_TOKEN` 与 `WRITE_TOKEN` Bearer 令牌隔离。

## 相关文档

- [后端说明 (backend/README.md)](backend/README.md)
- [安全说明 (backend/SECURITY.md)](backend/SECURITY.md)
- [接口文档 (API)](backend/docs/API.md)
- [部署指南 (DEPLOY)](backend/docs/DEPLOY.md)
- [商品报价目录与比价说明 (PRODUCT-CATALOG)](backend/docs/PRODUCT-CATALOG.md)
- [拼多多开放平台接入指南 (PDD-OPEN-PLATFORM)](backend/docs/PDD-OPEN-PLATFORM.md)
- [Sites MCP 集成契约 (SITES-MCP-INTEGRATION)](backend/docs/SITES-MCP-INTEGRATION.md)
- [ChatGPT 集成说明 (CHATGPT-INTEGRATION)](backend/docs/CHATGPT-INTEGRATION.md)
- [多源接入规划 (MULTI-SOURCE-PLAN)](backend/docs/MULTI-SOURCE-PLAN.md)
- [OpenAPI 3.1 规范](backend/openapi.yaml)

## 许可说明

本项目暂未添加开源许可证。在明确选定许可证之前，源码仅公开可见，默认不授予复用、修改或再分发授权。
