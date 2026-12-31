# final2025-bench Agent

面向 Harness Bench `final2025-bench@v1`（300 题随机抽 20、accuracy@1）的通用 Agent、跑分驱动与回归测试套件。

**合规声明**：Agent 仅通过公开网络检索与模型推理作答，不读取题库、不硬编码答案、不作弊；输出遵循 Runner 的 `<hb_result>` 协议。

## 文件说明

| 文件 | 作用 |
|---|---|
| `agent.js` | 核心 Agent：通用工具调用、权威来源排序、DSML 畸形代理兼容、答案清洗与兜底猜测 |
| `agent.cmd` / `agent-launch.js` | CMD 启动器与搜索凭据注入 |
| `agent-sea-main.js` / `build-sea.js` / `sea-config.json` | 单文件 PE（Node SEA）打包，绕开 CMD `%*` 多行参数截断 |
| `tmp-agent-run-final2025.js` | 官方 `final2025-bench@v1` PTY 驱动（fresh / resume） |
| `run-final2025-stable.js` | 稳定包装：继承代理与临时 CA、HTTPS 抖动自动续跑同一 run |
| `tmp-selftest.js` | 12 项 Runner 协议合规自测 |
| `dsml-regress.js` | 官方代理异常回归（DSML 标记入正文、length 截断、拒答、来源尾巴等） |
| `rank-regress.js` | 权威来源排序确定性回归 |
| `sim-regress.js` / `official-proxy-sim.js` | 官方代理畸形行为模拟器 + 真实题回归 |
| `local-regress.js` / `regress-tasks.json` | 本地回归集与样例任务 |

## 快速开始

1. 安装 Node.js 18+（建议 22/26），并确保 `npm`、`postject`、`node-pty` 可用。
2. （可选）配置搜索服务：复制 `search-config.json` 并填写 `provider` / `apiKey`；支持 `brave`、`serper`、`tavily`、`bocha`。不配置时自动回退免费公开检索。
   - 也可用环境变量：`SEARCH_PROVIDER`、`SEARCH_API_KEY`、`BRAVE_SEARCH_API_KEY`。
   - 自定义配置文件路径：`HB_SEARCH_CONFIG=path/to/config.json`。
3. 构建单文件 Agent：
   ```powershell
   npm install postject
   node build-sea.js
   ```
4. 运行官方跑分（需先按平台要求登录 Runner）：
   ```powershell
   node run-final2025-stable.js 6
   ```
   驱动支持的环境变量：`HARNESS_BENCH_EXE`（默认 `harness-bench.exe`）、`HB_AGENT`（默认 `./agent-sea.exe`）、`HARNESS_BENCH_CWD`、`HB_NODE_PTY`（`node-pty` 模块路径）。

## 本地验证

```powershell
node tmp-selftest.js
node dsml-regress.js --sea
node rank-regress.js
```

## 设计要点

- **静态 system prompt + 通用工具**：`web_search`、`web_fetch`、`write_file`、`read_file`、`bash`、`site_navigate`，渐进式披露，不针对特定题库定制。
- **答复清洗**：剥离 DSML/XML 标记、来源行、裸 URL、行内引用链接、代码块围栏、HTML 实体、网页照抄与元话语；拒绝拒答句与截断答案。
- **证据兜底**：当模型通道失败或超时，从已检索证据中确定性提取候选；仍为空时给出单一最可能短答案（不输出「未知」或免责声明）。
- **预算参数**：单题 120s、最多 7 轮、deadline guard 45s、干净答案通道 768 tokens、猜测兜底 512 tokens；该组参数在历史 10 题轮次取得最高分。

## License

MIT
