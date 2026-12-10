# 2026-12-09 一次性执行器：Copilot / PI / Amp

> 状态：**已落地，未提交**；`.data/executor.json` 已把三档加入 `loaded`（有备份），**需重启服务生效**。
> 用户口径：这三档和豆包 CLI 一样做成**一次性外部 CLI 执行器**，不走 ACP。

## 一、为什么

2026-12-09 先接了 Qwen / Kimi / MiniMax 的 ACP；Copilot 的 ACP `session/new` 被 GitHub 403（普通 headless 可用），
PI / Amp 没有 ACP。用户拍板：Copilot / PI / Amp 走一次性执行器（`TASK.md` → CLI → `REPORT.md`），和豆包同一形态。

## 二、三个适配器

### Copilot CLI 1.0.122（`employee/copilot.ts`）

- 调用：`copilot [--resume <id>] [--model <m>] <权限参数> -p <提示> --output-format json`。
- **关键实测**：提示必须走 `-p` 参数；`-p -` 会被当成字面提示 `-`，piped stdin 只是上下文（施工单里「`-p -` 读 stdin」的假设已推翻）。
- JSONL 解析：`session.start.data.sessionId` / `assistant.message.data.content` / `result.exitCode`；
  `result.exitCode !== 0`、`session.error`、无 JSON 事件、空正文都判失败。
- 权限：`full` → `--allow-all`；`edit` / `read` → `--allow-all-tools --allow-all-paths`（非交互不能等确认，没有真正的只读档）。
- 续跑：`--resume <sessionId>`，`resumeWithSession: true`。

### PI Coding Agent 0.73.1（`employee/pi.ts`）

- 调用：`pi [--session <id>] [--model <m>] <权限参数> -p --mode json`，提示走 stdin（实测可读）。
- JSONL 解析：`type:"session".id` / `message_end.message`（assistant content[] text）/ `agent_end`；
  无 `agent_end`、error 事件、退出码非 0、空正文都判失败。
- 权限：`edit` / `read` → `--tools read,grep,find,ls,edit,write`；`full` 不加 `--tools`。
- 续跑：`--session <sessionId>`，`resumeWithSession: true`。

### Amp CLI（`employee/amp.ts`）

- 调用：`amp [--model <m>] -x`，提示走 stdin；默认只输出最后一条 assistant 文本。
- 解析：stdout 最后一段非空文本（去 ANSI）；exit 0 且正文非空才 ok；**没有 thread id**，`sessionId` 恒 null。
- 权限：Amp 用设置里的 `amp.dangerouslyAllowAll`，没有每调用命令行开关；本批不伪造参数，UI `permissions:null`，权限跟随 Amp 设置。
- 续跑：`resumeWithSession: false`；dispatch 判重派，但保留 `resume` 形态，把整份 `TASK.md` + 人对上一个问题的回答交回去，不吞回答、不假装续接。
- **本机 Amp 未登录/未接本地网关，没有真跑**；只做编译与单测。

## 三、服务端接入

- `executor-config.ts`：`EXECUTOR_KINDS` / `BUILTIN_CLI_KINDS` / `DEFAULT_LOADED_EXECUTOR_KINDS` / `SELECTABLE_EXECUTOR_KINDS`
  加三档；`EXECUTOR_KIND_BASE_INFO` 加 Copilot CLI（edit/full）、PI Coding Agent（edit/full）、Amp CLI（permissions:null）。
- `executor-doctor.ts`：`TARGET_SPECS` 加 `CHANCELLOR_COPILOT_BIN` / `_PI_BIN` / `_AMP_BIN`；浅扫描三档都能解析。
- `executor-probe.ts`：
  - Copilot 模型清单读 `~/.copilot/providers.json` 拼 `provider/id`；
  - PI 跑 `pi --list-models` 解析（表格在 stderr，已用合并输出）；
  - Amp 没有清单接口；
  - 「检测」三档走各自 `runCopilot/runPi/runAmp` 真跑一句「只回复 OK」，90 秒超时、失败只回分类话术。
- Web：`tasks-model.js` 显示名与打手卡、`tasks-redesign.js` 首字徽章；`web/icons/` 没有对应 SVG，图标回落首字。
- `.env.example` 补三档的 `CHANCELLOR_*_BIN/MODEL/PERMISSION` 变量名。
- `.data/executor.json` 的 `loaded` 追加 `copilot` / `pi` / `amp`；备份 `.data/executor.json.bak-20261209-oneshot`。

## 四、验证（2026-12-09 实跑）

| 项 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| 定向单测（copilot/pi/amp + resume-external + executor-config/doctor/task-picker + acp targets） | 67 / 67 |
| Copilot 真实调用（适配器） | `ok=true`，sessionId，正文 `OK` |
| PI 真实调用（适配器） | `ok=true`，sessionId，正文 `OK` |
| Copilot 设置页「检测」 | `ok=true`，清单 2 个，检测通过 |
| PI 模型清单 | 解析出 55 个 `provider/model` |
| Amp | **未真跑**（未登录/未接网关，会挂起） |
| `detectLocalClis` | 三档 `detected:true`：copilot → npm-loader.js、pi → dist/cli.js、amp → amp.exe |
| `executorView` | 三档 `loaded:true`、`selectable:true` |
| 全量单测（242 文件 + 测试隔离） | **2246 / 2246，0 失败，exit 0** |

## 五、没做 / 已知边界

- **Copilot / PI 没有真正的只读档**：非交互模式不能等确认，`read` 按 `edit` 处理；界面只提供 edit/full。
- **Amp 未验证**：本机未登录、未接本地网关；权限跟随 Amp 设置，没有逐调用控制；没有 session id，续跑只能重派。
- **没有票级 E2E**：目前验到适配器真调 + 设置页检测；完整建单 → 工具步骤 → 审批 → 续跑还没跑。
- **Copilot 长提示**：提示走 `-p` 参数，受 Windows 命令行长度限制；TASK.md 任务书通常远低于上限，极端长任务未处理。
- **Copilot 的 ACP 仍 403**：本批走一次性，不影响 ACP 目标表；`EXECUTOR_ACP_KINDS` 不含 copilot。

## 六、回滚

- 运行态：从 `.data/executor.json` 的 `loaded` 移除三档，或在派活页卸载；恢复 `.data/executor.json.bak-20261209-oneshot`。
- 代码：还原 `employee/{copilot,pi,amp}.ts` 与 `types/config/employee/index/dispatch/lane`、服务端 `executor-{config,doctor,probe}.ts`、三个 web 文件、`.env.example` 的本批 hunk。
- 无新 env 总开关；三档都是普通执行器，卸载/移除 loaded 即不可派。
