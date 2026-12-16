// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ChatPanelMessage } from "@/lib/chat/turn-state";
import { useChatScroll } from "./use-chat-scroll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("preserves the reading position across pagination, collapse, and incoming messages", () => {
  const root = createRoot(document.createElement("div"));
  let scroll!: ReturnType<typeof useChatScroll>;
  function Harness({ messages }: { messages: ChatPanelMessage[] }) {
    scroll = useChatScroll(messages, messages);
    if (scroll.collapsed) return null;
    return <div onScroll={scroll.handleScroll} ref={node => {
      if (node) {
        Object.defineProperties(node, {
          clientHeight: { value: 160, configurable: true },
          scrollHeight: { value: scroll.visibleMessages.length * 20, configurable: true },
        });
      }
      scroll.messagesContainerRef.current = node;
    }} />;
  }

  vi.useFakeTimers();
  try {
    const messages: ChatPanelMessage[] = Array.from({ length: 45 }, (_, id) => ({ id, role: "user", text: String(id) }));
    act(() => root.render(<Harness messages={messages} />));
    act(() => vi.advanceTimersByTime(150));
    const list = scroll.messagesContainerRef.current!;
    expect(scroll.visibleMessages).toHaveLength(20);
    list.scrollTop = 50;
    act(() => { list.dispatchEvent(new Event("scroll")); });
    expect(scroll.visibleMessages).toHaveLength(40);
    expect(list.scrollTop).toBe(450);
    act(() => scroll.handleCollapse());
    act(() => root.render(<Harness messages={[...messages, { role: "kokoro", text: "New reply" }]} />));
    expect(scroll.unreadCount).toBe(1);
    act(() => scroll.handleExpand());
    act(() => vi.advanceTimersByTime(150));
    expect(scroll.messagesContainerRef.current?.scrollTop).toBe(450);
    expect(scroll.unreadCount).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
