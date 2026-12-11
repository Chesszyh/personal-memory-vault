export function attachmentStateLabel(status) {
  if (status === "deleted") return "内容已删除";
  if (status === "deletion_pending") return "删除未完成";
  return "";
}

export function canDeleteAttachment(attachment) {
  return ["localhost", "127.0.0.1"].includes(location.hostname)
    && Boolean(attachment.sha256)
    && (attachment.status === "deletion_pending" || (attachment.status === "resolved" && Boolean(attachment.download_url)));
}

export async function deleteAttachment(attachment, name) {
  if (!window.confirm(`删除「${name || "此附件"}」在归档中的文件内容？引用同一文件的快照也将无法下载。原始消息和附件记录会保留。`)) {
    return false;
  }
  const response = await fetch("/api/assets/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sha256: attachment.sha256 }),
  });
  if (!response.ok) {
    const payload = await response.json();
    throw new Error(payload.error?.message || "无法删除附件内容。");
  }
  return true;
}
