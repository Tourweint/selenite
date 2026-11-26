# persona_memory 手册纠正并默认关闭 · 2026-11-26

## 背景

`persona_memory` 是 2026-11-16 加的内置技能手册（`ts/apps/server/skills/persona_memory.md`），
教模型怎么查 persona-metric 的一生记忆库。2026-11-24 退役 `persona_recall` / `persona_write`
（`docs/变更记录/2026-11-24-退役记忆库旧形态（只留一套召回）.md`）时，工具、端点、闸门、测试都扫了，
**漏了这份技能手册**：它仍在索引里、仍处于启用状态，全文 7 处让模型调 `persona_recall`。

用户 2026-11-26 指出“手册和正文对不上、文件实际在哪也不对、根目录也没有”。核对结果：

- `persona_recall` 已删，现行唯一入口是 `recall`（`src/tools.ts:818`）；槽位=外部库时
  `recall` 直接查大库（`src/tools.ts:831`），没有第二个工具。
- 手册写的失败码 `persona_unavailable` 早已改成 `memory_unavailable`（`src/tools.ts:866`、`:874`）。
- 手册写“persona-metric 的 `ask.py`”，实际在 `analysis/ask.py`；仓库根目录没有，
  服务端识别惯例也是 `<root>/analysis/ask.py`（`src/memory-bank.ts:344`）。
- 手册里“本地 recall 只管最近 / 偏好、久远用 persona_recall”的二分已不成立。

## 改了什么

1. **重写手册**（仅文案，无代码 / 契约改动）：
   - 全文只写 `recall`；删掉 `persona_recall` / `persona_write` 与“两个库二选一”的旧前提。
   - 失败码改成 `memory_unavailable`；写入口改成 `remember`（外部槽）。
   - 读入口路径改成 `analysis/ask.py`，写入口 `repair.py`。
   - 保留仍有价值的行为提示：一次只问一件事、查不到换锚点最多两三次、
     coverage / unknown 要如实说、六组全空不要编、别人的话只转述意思。
2. **默认关闭这个实例的技能开关**：`PUT /api/v1/agent/skills/persona_memory/enabled`
   `{enabled:false}`。内置技能本来就是“默认全关、要开才进索引”的口径
   （`src/skill-state.ts`），这里只是把 11-16 手动打开的状态关回去；没有改仓库默认值。

## 为什么默认关

- 每轮已自动注入库目录 + 最多 3 条旧事（`PERSONA_MEMORY_INJECT`），`recall` 工具描述
  也说明了“想不起来先查”；手册只在深查、要出处时才有额外价值。
- 用户判断日常“用也没啥用”；保留文件、要用时在 设置 → 注入 → 技能 里打开即可。

## 验证

- 手册文件已按现行代码重读一遍，无 `persona_recall` / `persona_unavailable` 残留。
- `PUT .../enabled` 返回 `{"ok":true,"enabled":false}`；`.data/skills-state.json` 的
  `enabled` 里已没有 `persona_memory`。
- **未重启服务**：技能手册正文在启动时扫描进内存，本次重写要等服务端重启后才对新启用生效
  （当前是关闭状态，不影响会话）。已开会话的技能索引按会话冻结，新会话不再出现这一行。

## 明确不做

- 不删手册、不改 `recall` 工具描述、不新增“模型直接查 sqlite”的通道。
- 不改 `persona-metric` 的 `ask.py` / 表结构。
