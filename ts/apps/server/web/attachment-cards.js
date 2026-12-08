/**
 * 消息附件卡（2026-12-07 从 chat-thread.js 抽出）
 *
 * 普通会话与群聊共用同一套「图片缩略图 + 文件小卡」渲染：
 * 图片是 base64 data URL 缩略图（点击开 lightbox），文件只显示图标、名字与体积，
 * 不显示路径。调用方决定挂载位置（普通会话在正文上方，群聊在气泡正文上方）。
 */

import { openLightbox } from "./attachments.js";

/** 文件卡图标（Lucide file），输入框与消息里共用 */
const ATT_FILE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 把图片与文件卡追加到 root。images 只要求 { data, mimeType? }，
 * files 只要求 { name, mimeType?, bytes? }；空数组/缺数据的项直接跳过。
 */
function mountMessageAttachments(root, images, files) {
  if (!root) return;
  if (Array.isArray(images) && images.length > 0) {
    const host = document.createElement("div");
    host.className = "msg-images";
    for (const image of images) {
      if (!image || !image.data) continue;
      const img = document.createElement("img");
      img.src = `data:${image.mimeType || "image/png"};base64,${image.data}`;
      img.alt = "图片";
      img.loading = "lazy";
      img.addEventListener("click", () => openLightbox(img.src));
      host.append(img);
    }
    if (host.children.length) root.append(host);
  }
  if (Array.isArray(files) && files.length > 0) {
    const host = document.createElement("div");
    host.className = "msg-files";
    for (const file of files) {
      if (!file || !file.name) continue;
      const card = document.createElement("div");
      card.className = "msg-file";
      const icon = document.createElement("span");
      icon.innerHTML = ATT_FILE_ICON;
      const main = document.createElement("span");
      main.className = "msg-file-main";
      const name = document.createElement("span");
      name.className = "msg-file-name";
      name.textContent = file.name;
      const meta = document.createElement("span");
      meta.className = "msg-file-meta";
      meta.textContent =
        [file.mimeType, formatBytes(file.bytes)].filter(Boolean).join(" · ") || "文件";
      main.append(name, meta);
      card.append(icon, main);
      host.append(card);
    }
    if (host.children.length) root.append(host);
  }
}

export { ATT_FILE_ICON, formatBytes, mountMessageAttachments };
