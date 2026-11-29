"use client";

import { useSyncExternalStore } from "react";
import { useI18n } from "@/hooks/useI18n";
import { readChatAutoScroll, subscribeChatAutoScroll, writeChatAutoScroll } from "@/lib/chat-auto-scroll";
import { historyClientCache } from "@/lib/history-client-cache";
import { historyDisk } from "@/lib/history-disk-cache";
import { readHistoryDiskEnabled, subscribeHistoryDiskEnabled, writeHistoryDiskEnabled } from "@/lib/history-disk-preference";

function changeHistoryDisk(enabled: boolean) {
  writeHistoryDiskEnabled(enabled);
  if (enabled) historyClientCache.persist();
  else void historyDisk.clear();
}

export function ChatDisplaySettings() {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const enabled = useSyncExternalStore(subscribeChatAutoScroll, readChatAutoScroll, () => true);
  const diskEnabled = useSyncExternalStore(subscribeHistoryDiskEnabled, readHistoryDiskEnabled, () => true);
  return (
    <>
    <section style={{ marginTop: 16, padding: 14, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)" }}>
      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
        {zh ? "新消息自动滚动" : "Auto-scroll to new messages"}
        <input type="checkbox" role="switch" checked={enabled} onChange={(event) => writeChatAutoScroll(event.target.checked)} style={{ accentColor: "var(--accent)", width: 18, height: 18 }} />
      </label>
      <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-muted)" }}>
        {zh
          ? "默认开启，记住此浏览器的选择。上翻查看历史时暂停跟随，继续翻阅会重新计时。手动滚到底部立即恢复；否则在最后一次滚动 1 分钟后恢复。只有新消息或流式更新才会带动滚动。关闭后，新消息不会改变阅读位置。"
          : "On by default, remembered in this browser. Scrolling through history pauses following. Scroll back to the bottom to resume immediately, or wait one minute after your last scroll. Only new messages or streaming updates move the view. When off, new messages do not move your reading position."}
      </div>
    </section>
    <section style={{ marginTop: 16, padding: 14, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)" }}>
      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
        {zh ? "在此浏览器保存对话缓存" : "Keep conversations in this browser"}
        <input type="checkbox" role="switch" checked={diskEnabled} onChange={(event) => changeHistoryDisk(event.target.checked)} style={{ accentColor: "var(--accent)", width: 18, height: 18 }} />
      </label>
      <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-muted)" }}>
        {zh
          ? "默认开启，只影响此浏览器。会话列表和最近的对话（最多 150 个）保存在本机磁盘，刷新或网络不好时先显示它们，再向服务器更新。关闭会立即删除已保存的内容，退出登录也会删除。公用设备建议关闭。"
          : "On by default, for this browser only. The session list and recent conversations (up to 150) are stored on this device, so a reload or a weak connection shows them first and then updates from the server. Turning this off deletes them immediately; so does signing out. Turn it off on shared devices."}
      </div>
    </section>
    </>
  );
}
