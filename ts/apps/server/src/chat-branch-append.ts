import { contentText } from "@earendil-works/pi-ai";
import type { Tx } from "@earendil-works/pi-durable";
import type { BranchPlan } from "@lifediary/agent/agent/branch-copy.ts";

/**
 * 分支来源 / 副本标题的兜底（2026-11-17 批3b 验收补）：源会话没改过名时，
 * `chatTitles()` 是空的；取第一条用户消息首行，别让来源行只能写「一条会话」。
 */
export function firstUserLineOf(
  entries: ReadonlyArray<{ kind: string; model?: readonly unknown[] }>,
): string {
  for (const entry of entries) {
    if (entry.kind !== "pi.user") continue;
    const message = entry.model?.[0] as { content?: unknown } | undefined;
    const text = message
      ? contentText(message.content as Parameters<typeof contentText>[0]).trim()
      : "";
    if (text) return text.split(/\r?\n/, 1)[0].slice(0, 40);
  }
  return "";
}

export async function appendBranchEntries(tx: Tx, destinationId: number, plan: BranchPlan): Promise<void> {
  const headRemaps = new Map(plan.headRemaps.map((item) => [item.entryIndex, item.headIndex]));
  const editRemaps = new Map<number, Array<{ editIndex: number; targetIndex: number }>>();
  for (const item of plan.editRemaps) {
    const list = editRemaps.get(item.entryIndex) ?? [];
    list.push({ editIndex: item.editIndex, targetIndex: item.targetIndex });
    editRemaps.set(item.entryIndex, list);
  }
  const newIds: number[] = [];
  for (let index = 0; index < plan.entries.length; index += 1) {
    const draft: Record<string, unknown> = { ...plan.entries[index] };
    // EntryDraft 不接受源会话分配的身份字段
    delete draft.id;
    delete draft.conversationId;
    delete draft.byTaskId;
    const headRemap = headRemaps.get(index);
    if (headRemap !== undefined) {
      const headId = newIds[headRemap];
      if (headId !== undefined) draft.head = headId;
      else delete draft.head;
    }
    const edits = editRemaps.get(index);
    if (edits && Array.isArray(draft.edits)) {
      // 先克隆再改，别动计划对象；目标新 id 尚不存在（被丢弃 / 顺序异常）就删掉这条 edit。
      const cloned = (draft.edits as Array<Record<string, unknown>>).map((edit) => ({ ...edit }));
      const drop = new Set<number>();
      for (const { editIndex, targetIndex } of edits) {
        const targetId = newIds[targetIndex];
        if (targetId === undefined) drop.add(editIndex);
        else cloned[editIndex].target = targetId;
      }
      const kept = cloned.filter((_, editIndex) => !drop.has(editIndex));
      if (kept.length > 0) draft.edits = kept;
      else delete draft.edits;
    }
    const appended = await tx.appendEntry(destinationId as never, draft as never);
    newIds[index] = Number(appended.id);
  }
}
