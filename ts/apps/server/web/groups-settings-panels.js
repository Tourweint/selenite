/**
 * 群设置抽屉：成员 / 回复 + 保存动作
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { paintAvatar } from "./avatar.js";
import { el } from "./dom.js";
import { groupMemberAvatar, groups, initGroups } from "./groups-base.js";
import { clearGroupAtHint, closeGroupAtPop, groupAt, moveGroupAt, pickGroupAt, resizeGroupInput, sendGroupMessage, stopGroupRoundWeb, updateGroupAtPop, updateGroupSendState } from "./groups-composer.js";
import { openCreateGroupModal } from "./groups-create.js";
import { closeGroupSettingsDrawer, groupSettingsOpen, gs, gsHead, openGroupSettingsDrawer, renderGroupSettings } from "./groups-settings.js";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN } from "./groups-thread.js";
import { openGroupChat } from "./groups-list.js";
import { request } from "./net.js";
import { openSecMenu } from "./sec-menu.js";
import { mountSegmented, syncSegmented } from "./settings-atoms.js";
import { openConfirm, toast } from "./ui-atoms.js";

function renderGroupSettingsMembers(drawer) {
  drawer.append(gsHead("成员", { back: true }));
  const body = document.createElement("div");
  body.className = "cs-body";
  const group = gs.group;
  const inGroup = new Set(group.members.map((m) => m.partnerId));
  const candidates = gs.partners
    .filter((p) => p.id !== "chief" || !inGroup.has("chief"))
    .filter((p) => !inGroup.has(p.id));
  const hint = document.createElement("p");
  hint.className = "set-hint";
  hint.style.padding = "12px 16px 4px";

  const render = () => {
    body.replaceChildren();
    const count = group.members.length;
    hint.textContent = `${count} / ${GROUP_MEMBER_MAX} 人` + (count >= GROUP_MEMBER_MAX ? " · 已满员" : "");
    body.append(hint);

    for (const member of group.members) {
      const isDuty = member.partnerId === group.responderPartnerId && group.responderKind === "member";
      const row = document.createElement("div");
      row.className = "gs-member-row";
      const avatar = document.createElement("span");
      avatar.className = "pt-avatar";
      paintAvatar(avatar, groupMemberAvatar(member), member.name);
      const main = document.createElement("div");
      main.className = "gs-member-main";
      const nameNode = document.createElement("div");
      nameNode.className = "gs-member-name";
      nameNode.textContent = member.name;
      main.append(nameNode);

      const actions = document.createElement("div");
      actions.className = "gs-member-actions";
      if (group.responderKind === "member") {
        const dutyBtn = document.createElement("button");
        dutyBtn.type = "button";
        dutyBtn.className = "gs-chip-btn";
        dutyBtn.setAttribute("aria-pressed", isDuty ? "true" : "false");
        dutyBtn.textContent = isDuty ? "值日" : "设为值日";
        dutyBtn.disabled = isDuty;
        dutyBtn.addEventListener("click", () => void patchGroup({ responderPartnerId: member.partnerId }));
        actions.append(dutyBtn);
      }
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "gs-chip-btn is-danger";
      removeBtn.textContent = "移出";
      removeBtn.disabled = count <= GROUP_MEMBER_MIN;
      if (removeBtn.disabled) removeBtn.title = `群至少保留 ${GROUP_MEMBER_MIN} 人`;
      removeBtn.addEventListener("click", async () => {
        if (count <= GROUP_MEMBER_MIN) {
          toast(`群至少保留 ${GROUP_MEMBER_MIN} 人`);
          return;
        }
        const ok = await openConfirm({
          title: "移出群",
          message: `把「${member.name}」移出群？`,
          detail: "群里的历史消息会保留。",
          confirmText: "移出",
        });
        if (!ok) return;
        void patchGroup({ removeMemberIds: [member.partnerId] });
      });
      actions.append(removeBtn);
      row.append(avatar, main, actions);
      body.append(row);
    }

    // 2026-12-08：「可加的执事都已在这个群里」删掉——没候选时整个「加人」分区不渲染。
    // .gs-section-label 样式保留（「值日执事」分区共用），这里只是不挂节点。
    if (candidates.length) {
      const label = document.createElement("div");
      label.className = "gs-section-label";
      label.textContent = "加人";
      body.append(label);

      const list = document.createElement("div");
      list.className = "gs-add-list";
      const full = group.members.length >= GROUP_MEMBER_MAX;
      for (const partner of candidates) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "gs-add-row";
        button.disabled = full;
        const avatar = document.createElement("span");
        avatar.className = "pt-avatar";
        paintAvatar(avatar, partner.avatar || null, partner.name);
        const nameNode = document.createElement("span");
        nameNode.textContent = partner.name;
        const plus = document.createElement("span");
        plus.className = "gs-add-plus";
        plus.textContent = full ? "已满员" : "加入";
        button.append(avatar, nameNode, plus);
        if (partner.id === "chief") {
          button.title = "总管进群后就是普通成员，不参与路由（值日 / @ 都照常）";
        }
        button.addEventListener("click", () => {
          void patchGroup({ addMemberIds: [partner.id] });
        });
        list.append(button);
      }
      body.append(list);
    }
  };
  render();
  drawer.append(body);
}

/** 回应口径三档：改选中态 + 让胶囊滑过去（首帧/无选中由 syncSegmented 自己处理） */
function selectReplyKind(seg, kind) {
  for (const button of seg.querySelectorAll("button")) {
    button.setAttribute("aria-checked", String(button.dataset.kind === kind));
  }
  syncSegmented(seg);
}

/** 切换回应口径：全员要二次确认；胶囊先乐观滑到新档，PATCH 失败再滑回来 */
async function chooseReplyKind(seg, kind, event) {
  const group = gs.group;
  if (!group || group.responderKind === kind) return;
  if (kind === "everyone") {
    const ok = await openConfirm({
      title: "改成全员回",
      message: `「${group.name}」改成不 @ 就全员回？`,
      detail: "每位成员都会各跑一次模型，账单和等待都会随人数增长。",
      confirmText: "改成全员回",
    });
    if (!ok) return;
  }
  const payload = { responderKind: kind };
  // 换成 member 而没有值日时，顺手把第一位设成值日（否则服务端 400）
  if (kind === "member" && !group.responderPartnerId) {
    const first = group.members[0];
    if (first) payload.responderPartnerId = first.partnerId;
  }
  const previous = group.responderKind;
  selectReplyKind(seg, kind);
  const saved = await patchGroup(payload);
  if (!saved) {
    selectReplyKind(seg, previous);
    return;
  }
  // 键盘切档：重渲染 + openGroupChat 会把焦点带去输入框，这里送回选中项，
  // 否则方向键只生效一次。
  if (event?.detail === 0) {
    gs.node?.querySelector(`.gs-reply-mode button[data-kind="${kind}"]`)?.focus();
  }
}

/** 二级页：回应口径（三段胶囊 + 值日名单；档名之外不加说明句） */
function renderGroupSettingsReply(drawer) {
  drawer.append(gsHead("回应口径", { back: true }));
  const body = document.createElement("div");
  body.className = "cs-body";
  const group = gs.group;

  const options = [
    {
      kind: "member",
      title: "值日执事回",
    },
    {
      kind: "everyone",
      title: "全员按顺序回",
    },
    {
      kind: "mentions",
      title: "只回点名",
    },
  ];

  const block = document.createElement("div");
  block.className = "gs-reply-mode-block";
  const label = document.createElement("div");
  label.className = "gs-reply-mode-label";
  label.textContent = "回应方式";
  const seg = document.createElement("div");
  seg.className = "segmented slide gs-reply-mode";
  seg.setAttribute("role", "radiogroup");
  seg.setAttribute("aria-label", "回应方式");
  const plate = document.createElement("span");
  plate.className = "segmented-plate";
  plate.setAttribute("aria-hidden", "true");
  seg.append(plate);
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "radio");
    button.dataset.kind = option.kind;
    button.setAttribute("aria-checked", group.responderKind === option.kind ? "true" : "false");
    button.textContent = option.title;
    button.addEventListener("click", (event) => {
      void chooseReplyKind(seg, option.kind, event);
    });
    seg.append(button);
  }
  // 标准单选组键盘：左右方向键换档并同步选中；Tab 落在按钮上即可聚焦
  seg.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const buttons = Array.from(seg.querySelectorAll("button"));
    const focused = buttons.indexOf(document.activeElement);
    const index =
      focused >= 0
        ? focused
        : buttons.findIndex((button) => button.getAttribute("aria-checked") === "true");
    if (index < 0) return;
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = buttons[(index + step + buttons.length) % buttons.length];
    event.preventDefault();
    next.focus();
    next.click();
  });
  block.append(label, seg);
  body.append(block);

  if (group.responderKind === "member") {
    const duty = document.createElement("div");
    duty.className = "gs-reply-duty";
    const dutyLabel = document.createElement("div");
    dutyLabel.className = "gs-section-label";
    dutyLabel.textContent = "值日执事";
    duty.append(dutyLabel);
    for (const member of group.members) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "gs-row";
      row.setAttribute("aria-pressed", member.partnerId === group.responderPartnerId ? "true" : "false");
      const avatar = document.createElement("span");
      avatar.className = "pt-avatar";
      paintAvatar(avatar, groupMemberAvatar(member), member.name);
      const main = document.createElement("span");
      main.className = "gs-row-main";
      const title = document.createElement("span");
      title.className = "gs-row-title";
      title.textContent = member.name;
      main.append(title);
      // 值日标记只留圆点（2026-12-08 稿 A）：选中填 accent，未选中空圆
      const dot = document.createElement("span");
      dot.className = "gs-duty-dot";
      dot.setAttribute("aria-hidden", "true");
      row.append(avatar, main, dot);
      row.addEventListener("click", () => {
        if (member.partnerId === group.responderPartnerId) return;
        void patchGroup({ responderPartnerId: member.partnerId });
      });
      duty.append(row);
    }
    body.append(duty);
  }
  drawer.append(body);
  mountSegmented(seg);
}

/** 统一的 PATCH：成功就把新群写回并重渲染当前页；失败只 toast，草稿不丢。返回是否保存成功。 */
async function patchGroup(payload) {
  const group = gs.group;
  if (!group) return false;
  const response = await request(`/api/v1/groups/${encodeURIComponent(group.id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  }).catch(() => null);
  const data = await response?.json().catch(() => ({}));
  if (!response?.ok) {
    toast(data?.message || "没保存成功");
    return false;
  }
  gs.group = data.group ?? gs.group;
  groups.current = gs.group;
  gs.draft = { name: gs.group.name, notice: gs.group.notice || "" };
  gs.avatarDraft = gs.group.avatar || null;
  gs.avatarTouched = false;
  await initGroups();
  await openGroupChat(gs.group.id);
  renderGroupSettings();
  return true;
}

async function confirmDeleteGroup(group) {
  const ok = await openConfirm({
    title: "删除群组",
    message: `删群「${group.name}」？`,
    detail: "消息和成员关系一起删，不可恢复。",
    confirmText: "删群",
    danger: true,
  });
  if (!ok) return;
  const response = await request(`/api/v1/groups/${encodeURIComponent(group.id)}`, { method: "DELETE" }).catch(() => null);
  if (!response?.ok) {
    toast("删群失败");
    return;
  }
  closeGroupSettingsDrawer();
  toast("群已删除");
  await initGroups();
  // 列表页已删（2026-12-07）：删群后回主对话，侧栏群行由 initGroups 同步消失。
  location.hash = "#/";
}

/**
 * 执事选项（建群/加人用）；拿不到返回 null（弹窗里 toast 提示）
 *
 * 2026-11-07：**总管也要能进群**。总管在库里就是一行 partner（固定 id `chief`），
 * 服务端建群/加人一路都接受他（方案 §2.1「总管可被拉进群当普通成员，不做路由者」），
 * 之前这里 `.filter(p => p.id !== "chief")` 把它挡在前端，用户看到的就是「加不了总管」。
 * 现在只按状态筛；总管排在最前，并在界面上标注他的身份差异（普通成员，不路由）。
 */
async function fetchPartnerOptions() {
  try {
    const response = await request("/api/v1/partners", { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json().catch(() => ({}));
    const list = (Array.isArray(data.partners) ? data.partners : [])
      .filter((p) => p.status === "active")
      .sort((a, b) => Number(b.id === "chief") - Number(a.id === "chief"));
    // 重名在群里是 @ 歧义源：建群入口就拦（服务端同样校验）
    const seen = new Set();
    for (const partner of list) {
      if (seen.has(partner.name)) {
        toast(`有重名执事「${partner.name}」，先改名再建群`);
        return null;
      }
      seen.add(partner.name);
    }
    return list;
  } catch {
    return null;
  }
}

/* 群组事件接线 */
el.groupsBack?.addEventListener("click", () => {
  // 列表页已删（2026-12-07）：群会话的返回键直接回主对话。
  location.hash = "#/";
});
el.groupSettingsBtn?.addEventListener("click", () => {
  if (groupSettingsOpen()) closeGroupSettingsDrawer();
  else openGroupSettingsDrawer();
});
el.groupSend?.addEventListener("click", () => {
  // 发/停同槽：发送中这颗钮就是停止。
  if (groups.sending) void stopGroupRoundWeb();
  else void sendGroupMessage();
});
el.groupInput?.addEventListener("input", () => {
  resizeGroupInput();
  updateGroupSendState();
  updateGroupAtPop();
  // 用户开始改正文：上一轮重名候选条已经过时，收掉（2026-11-08 批三）
  clearGroupAtHint();
});
el.groupInput?.addEventListener("keydown", (event) => {
  // 输入法拼写中：上下键属于候选词，不能拿来走 @ 列表
  if (event.isComposing || event.keyCode === 229) return;
  if (groupAt.open) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveGroupAt(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveGroupAt(-1);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey) {
      event.preventDefault();
      pickGroupAt(groupAt.index);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeGroupAtPop();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendGroupMessage();
  }
});
// @ 入口 2026-12-08 收进加号菜单（「@ 点名」），不再有独立按钮。
// 群组轨道钮的点击改挂悬停卡开关（见轨道悬停浮卡段，2026-11-13）——
// 列表页 2026-12-07 已删，群会话从侧栏群行直接进；建群留在展开态分区的 ⋯ 菜单。
// 分组头的折叠由上面 SIDE_SECTIONS 那个循环统一注册；**这里不要再绑一次**——
// 同一元素上两个 toggleSection 会互相抵消（点一下收起、紧接着又展开），
// 表现成"群组点了没反应、也没有动画"（2026-11-07 实测踩到）。
// 群组 ⋯（2026-11-14 由 ＋ 改）：只留建群（列表页 2026-12-07 已删）。
// 建群直接开弹窗；群组未启用时整颗按钮 disabled（见 groups-base 的可用性同步）。
el.secGroupsMore?.addEventListener("click", () => {
  // 列表页已删（2026-12-07）：⋯ 只留建群；群会话从侧栏群行直接进。
  openSecMenu(el.secGroupsMore, [
    {
      label: "新建群组",
      run: () => void openCreateGroupModal(),
    },
  ]);
});

export { confirmDeleteGroup, fetchPartnerOptions, patchGroup, renderGroupSettingsMembers, renderGroupSettingsReply };
