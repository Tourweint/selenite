# 2026-12-09 ACP 执行器接入 Qwen / Kimi / MiniMax

> 状态：**已落地，未提交**；运行配置已写入 `.env` / `.data/executor.json`（有备份），**需重启服务生效**。
> 背景：用户把 D 盘新装的 AI CLI 接到本地网关后，要求逐个试 ACP，能接的接进派活体系。

## 一、审计结果（2026-12-09 实读配置 + 真探针）

### 网关配置

| CLI | 版本 | 配置落点 | 本地网关 | ACP |
|---|---|---|---|---|
| Qwen Code | 0.29.6 | `~/.qwen/settings.json` | **是** `127.0.0.1:3425/v1` | **是** `qwen --acp` |
| Kimi Code | 2.9.1 | `D:\ai-cli\kimi-home\config.toml`（`KIMI_CODE_HOME`） | **是** `127.0.0.1:3425/v1` | **是** `kimi acp` |
| MiniMax Code | 0.8.5 | `D:\ai-cli\minimax-data\config.yaml`（`MINIMAX_DATA_DIR`） | **是** `127.0.0.1:3425`（anthropic-messages） | **是** `mcode acp` |
| Copilot CLI | 1.0.122 | `~/.copilot/providers.json` | **是** `127.0.0.1:3425/v1` | 有 `--acp`，但 `session/new` 被 GitHub 403 |
| PI | 0.73.1 | `~/.pi/agent/models.json` | **是** `127.0.0.1:3425/v1` | 无 ACP（有私有 `--mode rpc`） |
| Gemini CLI | 0.72.1 | `~/.gemini/settings.json` | **否**（无 baseUrl / 无 key） | 有 `--acp`，但会走 Google 官方 |
| Amp | 0.0.179… | 默认 settings 不存在 | **否** | 无 ACP |

magpie 的 `applied.json` 也印证：今天只应用了 kimi / minimax-code / qwen / copilot / pi，**没有 Gemini / Amp**。

### ACP 真探针（仓库自己的 `AcpClient`：initialize → session/new → prompt「只回复 OK」）

| kind | 结果 | 能力 |
|---|---|---|
| qwen | **PASS**，`end_turn` + `OK`，proto=1 | `loadSession=true`；**无 `session/close`（-32601）**，关闭靠 EOF/杀树 |
| kimi | **PASS**，`end_turn` + `OK`，proto=1 | `loadSession=true`；`session/close` ✅ |
| minimax | **PASS**，`end_turn` + `OK`，proto=1 | `loadSession=true`；`session/close` ✅ |
| gemini | 失败：`Gemini API key is missing or not configured` | 未接本地网关，**不接** |
| copilot | 失败：GitHub `403 not authorized to use this Copilot feature` | 账号无该功能权限，**不接** |

## 二、接入了什么

### chancellor 核心（`ts/packages/chancellor/src/`）

- `types.ts`：`BUILTIN_EMPLOYEE_KINDS` 增 `qwen / kimi / minimax`。
- `employee/acp/targets.ts`：
  - `ACP_TARGET_KINDS` 扩到 6 档；新增三条能力（Qwen close=false/kill=true，Kimi/MiniMax close=true/kill=false，三者 load=true）；
  - 启动参数：qwen=`--acp`，kimi/minimax=`acp`；
  - 新增 `resolveQwenLauncher`（包装 `.cmd` → `qwen-code\node\node.exe` + `lib\cli-entry.js`）与 `resolveMiniMaxLauncher`（`mcode.cmd` → `current` 版本下 `@minimax-ai/code/cli.js` + 宿主 node）；**不 spawn `.cmd`**；
  - 导出 `resolveAcpLauncher` 给 doctor 同源复用。
- `config.ts`：新增 `QWEN_BIN` / `KIMI_BIN` / `MINIMAX_BIN`（`CHANCELLOR_*_BIN` 覆盖）；`resolveProfile` 让 `profile.bin` 能进 ACP launch；`EXECUTOR_ACP_KINDS` 默认四档（opencode/qwen/kimi/minimax，ACP 总开关仍默认关）。
- `employee/index.ts`：ACP 关时 `capabilitiesOf` 对三档仍返回 ACP 能力，`createEmployee` 抛明确错误「只支持 ACP」；开闸后走 `createAcpEmployee`。
- `dispatch.ts`：三档进 `EXTERNAL_CLI_KINDS`，续跑走 `session/load`。
- `lane.ts`：三档默认并发 2。

### 服务端（`ts/apps/server/src/`）

- `executor-config.ts`：`EXECUTOR_KINDS` / `BUILTIN_CLI_KINDS` / `DEFAULT_LOADED_EXECUTOR_KINDS` / `SELECTABLE_EXECUTOR_KINDS` 加三档；`EXECUTOR_KIND_BASE_INFO` 加 Qwen Code / Kimi Code / MiniMax Code（ACP 逐次审批，`permissions:null`，模型跟随 CLI 配置）；qwen/minimax `requiresBin:true`。
- `executor-doctor.ts`：`TARGET_SPECS` 加三档；`launcherForBuiltin` 走 `resolveAcpLauncher`（包装 `.cmd` 解到 node+入口脚本，体检路径显示入口脚本而不是 node.exe）。
- `executor-probe.ts`：ACP 三档的「清单」返回「模型跟随 CLI 配置」；「检测」走**真 ACP 握手 + 一句 prompt**（90 秒超时、失败只回分类话术、finally shutdown + 清临时目录）。
- Web：`tasks-model.js` 显示名与打手卡、`tasks-executor-chip.js` 图标（qwen/kimi 有现成 SVG）、`tasks-redesign.js` 首字徽章。
- `.env.example`：补 `EXECUTOR_ACP` / `EXECUTOR_ACP_KINDS` / `CHANCELLOR_*_BIN` / `KIMI_CODE_HOME` / `MINIMAX_DATA_DIR` 变量名与说明。

### 运行配置（不进 git，有备份）

- `ts/apps/server/.env` 追加：`EXECUTOR_ACP=true`、`EXECUTOR_ACP_KINDS=qwen,kimi,minimax`、三条 `CHANCELLOR_*_BIN`、`KIMI_CODE_HOME`、`MINIMAX_DATA_DIR`。
  - **刻意不含 opencode**：现有 opencode 继续走旧的一次性实现，避免顺手改变已在用的执行器；要切它只需把 `opencode` 加进这一行。
  - 备份：`ts/apps/server/.env.bak-20261209-acp`。
- `ts/apps/server/.data/executor.json` 的 `loaded` 追加 qwen/kimi/minimax（employee 仍 pool）。
  - 备份：`ts/apps/server/.data/executor.json.bak-20261209-acp`。

## 三、验证（2026-12-09 实跑）

| 项 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| 定向单测（executor-config / executor-doctor / task-executor-picker / acp targets / acp employee） | **66 / 66 通过** |
| 仓库 `AcpClient` 真握手 + prompt（qwen/kimi/minimax） | **3 / 3 PASS**（proto=1，end_turn，文本 OK） |
| 设置页「检测」路径 `probeExecutor(kind, model)` | **3 / 3 ok:true**，ACP 握手通过 |
| `detectLocalClis` 扫描 | 三档 `detected:true`，路径分别指向 `qwen-code/lib/cli-entry.js`、`kimi/bin/kimi.exe`、`releases/0.8.5/.../cli.js` |
| `createEmployee` 三档 | 三档都返回 ACP 雇员，`resumeWithSession=true`（`.env` 加载后实跑） |
| 全量单测（242 文件 + 测试隔离） | **2243 / 2243，0 失败，exit 0** |

## 四、2026-12-09 追加决定（用户口径）

- **Gemini CLI 已卸载**：用户确认 Gemini 官方基本不维护个人版，要求删掉。已用
  `npm uninstall -g @google/gemini-cli --prefix D:/ai-cli/npm` 移除（5 个包 + `gemini`/`gemini.cmd`/`gemini.ps1` shim）；
  `C:\Users\Tourweint\.gemini` **没有删**——里面是 Antigravity 的 `antigravity/`、`antigravity-ide/` 等数据，不是 Gemini CLI 专属。
- **Copilot / PI / Amp 不走 ACP，改走一次性执行器**：用户登录后普通 headless（`copilot -p`）已可用；
  但 `copilot --acp` 的 `session/new` 仍返回 GitHub `403 unauthorized: not authorized to use this Copilot feature`
  （加本地模型参数也一样）。PI / Amp 没有 ACP。按用户后续拍板，三档已按「和豆包一样」的一次性执行器接入，
  见 `docs/变更记录/2026-12-09-一次性执行器Copilot-PI-Amp.md`；本记录只负责 ACP 三档。
- **豆包占位（不改变现有能力）**：豆包 CLI 已有一次性执行器（`doubao`），本批**不把它改成占位、不禁用**；
  在 ACP 视角它同样没有 ACP，因此不加入 `EXECUTOR_ACP_KINDS`。如果以后要停用豆包执行器，需单独拍板。
- **Antigravity（agy CLI）暂不接**：本机装的是 Antigravity IDE（`D:\Program Files\Antigravity IDE` 2.5.5 与
  `%LOCALAPPDATA%\Programs\antigravity` 2.18.1），**没有 `agy` CLI**；官方 ACP 只由 `agy` CLI 提供
  （`agy acp --stdio --process-per-session`，需先 `agy` 登录；initialize 后按官方要求 `authenticate`）。
  用户明确「容易封号、我也不用、等有人觉得需要再弄」，因此**没有安装/运行 agy，也没有接进执行器**。
  后续参考：官方文档 `antigravity.google/docs/ide/extensions/acp`；社区实现
  `system1970/opencode-antigravity-acp`、`simonepri/refined-antigravity-acp`、`shubzkothekar/antigravity-acp`
  （均以 `agy acp` 为底座，核心是 initialize → authenticate → session/new → session/prompt）。
- **没有 ACP 的 CLI 不接**：Doubao/PI/Amp 等保持原样；派活过程中仍只显示现有「工作运行中」占位/过程行，
  不为它们另造协议适配。

## 五、没做 / 已知边界

- **Gemini / Amp 没接**：Gemini 没接本地网关（需要 `GOOGLE_GEMINI_BASE_URL` + `GEMINI_API_KEY`，且 ACP 文件读写可能依赖 client fs proxy，当前声明 `fs=false`）；Amp 没有 ACP、也没有本地网关配置。
- **Copilot 没接**：ACP 能启动，但 `session/new` 被 GitHub 403「not authorized to use this Copilot feature」，是账号权限问题，不是配置。
- **UI 的模型 / 权限档对新档不生效**：ACP 路径只读 `profile.bin`；模型跟随各 CLI 自己的配置，权限走 `session/request_permission` 逐次审批（allow once / reject，fail-closed）。要支持 `session/set_model` / `set_mode` 需另开一批。
- **没有做完整票级派活 E2E**：目前验到「真握手 + 一句 prompt + 设置页检测」；真正建单、工具步骤、审批往返、取消、`session/load` 续跑仍未在 ticket 链路上跑过。
- **Qwen 无 `session/close`**：收尾走 EOF，8 秒不退杀树；`killProcessTreeOnClose=true`。
- **Copilot/PI/Amp 未来可能变**：本次只按当前版本与账号状态判定。

## 六、回滚

- 运行态：`EXECUTOR_ACP=false`（或删 `.env` 里四行）→ 三档派单直接报「只支持 ACP」，opencode 回到旧实现；`git` 不涉及。
- 配置回滚：恢复 `.env.bak-20261209-acp` 与 `.data/executor.json.bak-20261209-acp`。
- 代码回滚：还原本批 `ts/packages/chancellor/src/{types,config,dispatch,lane}.ts`、`employee/acp/targets.ts`、`employee/index.ts`、`package.json` 与 `ts/apps/server/src/{executor-config,executor-doctor,executor-probe}.ts`、三个 web 文件、`.env.example` 的 hunk。
- 三档 ACP 都是显式开关，默认 `EXECUTOR_ACP=false` 时不改变现有派活。
