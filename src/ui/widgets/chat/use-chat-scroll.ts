import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatPanelMessage } from "@/lib/chat/turn-state";
import { computeTargetScrollTop, isScrollAtBottom, computeAnchoredScrollTop, type ChatScrollSnapshot } from "./chat-scroll-state";

const PAGE_SIZE = 20;

/** Kept mounted with the panel so reopening it restores the reader's place. */
export function useChatScroll(messages: ChatPanelMessage[], deferredMessages: ChatPanelMessage[]) {
  const [collapsed, setCollapsed] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const visibleMessages = deferredMessages.slice(-visibleCount);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [hasNewMessagesBelow, setHasNewMessagesBelow] = useState(false);
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const userScrolledRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const savedScrollSnapshotRef = useRef<ChatScrollSnapshot | null>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorFrame = useRef<number | null>(null);

  const waitForScroll = useCallback((delay: number) => {
    if (scrollTimer.current !== null) clearTimeout(scrollTimer.current);
    isProgrammaticScrollRef.current = true;
    scrollTimer.current = setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      scrollTimer.current = null;
    }, delay);
  }, []);

  // Scroll only after the deferred messages have reached the DOM.
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (container && !userScrolledRef.current) {
      waitForScroll(50);
      container.scrollTop = container.scrollHeight;
    }
  }, [deferredMessages, waitForScroll]);

  useLayoutEffect(() => {
    if (collapsed || !messagesContainerRef.current) return;
    waitForScroll(120);
    const restoreScroll = () => {
      const el = messagesContainerRef.current;
      if (!el) return;
      const target = computeTargetScrollTop(
        savedScrollSnapshotRef.current,
        el.scrollHeight,
        el.clientHeight
      );
      el.scrollTop = target.scrollTop;
      userScrolledRef.current = target.userScrolled;
    };

    restoreScroll();

    let frame = requestAnimationFrame(() => {
      restoreScroll();
      frame = requestAnimationFrame(restoreScroll);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
      if (scrollTimer.current !== null) clearTimeout(scrollTimer.current);
    };
  }, [collapsed, waitForScroll]);

  const rememberPosition = useCallback((container: HTMLDivElement, threshold?: number) => {
    const { scrollTop, scrollHeight, clientHeight } = container;
    const isAtBottom = isScrollAtBottom(scrollTop, scrollHeight, clientHeight, threshold);
    userScrolledRef.current = !isAtBottom;
    savedScrollSnapshotRef.current = { scrollTop, scrollHeight, clientHeight, isAtBottom };
    return isAtBottom;
  }, []);

  const handleScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current) return;
    const container = messagesContainerRef.current;
    if (!container) return;
    const atBottom = rememberPosition(container, 120);
    setShowScrollBottom(!atBottom);
    if (atBottom) setHasNewMessagesBelow(false);

    if (container.scrollTop < 100 && visibleCount < deferredMessages.length && !prependAnchor.current) {
      prependAnchor.current = { scrollHeight: container.scrollHeight, scrollTop: container.scrollTop };
      setVisibleCount(count => count + PAGE_SIZE);
    }
  }, [deferredMessages.length, visibleCount, rememberPosition]);

  // Keep the same row at the top of the viewport after revealing earlier messages.
  useLayoutEffect(() => {
    const anchor = prependAnchor.current;
    prependAnchor.current = null;
    const container = messagesContainerRef.current;
    if (!anchor || !container) return;
    const target = computeAnchoredScrollTop(anchor.scrollTop, anchor.scrollHeight, container.scrollHeight);
    if (target !== container.scrollTop) {
      isProgrammaticScrollRef.current = true;
      container.scrollTop = target;
      anchorFrame.current = requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
        anchorFrame.current = null;
      });
    }
  }, [visibleCount]);

  // 离开底部时侦测新到达消息以点亮悬浮指示灯
  useEffect(() => {
    if (userScrolledRef.current && messages.length > 0) {
      setHasNewMessagesBelow(true);
    }
  }, [messages.length]);

  const scrollToBottomSmooth = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    userScrolledRef.current = false;
    setShowScrollBottom(false);
    setHasNewMessagesBelow(false);
    waitForScroll(300);
    container.scrollTo({
      top: container.scrollHeight,
      behavior: "smooth",
    });
  }, [waitForScroll]);

  // Track unread messages while collapsed
  useEffect(() => {
    if (collapsed && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === "kokoro") {
        setUnreadCount(prev => prev + 1);
      }
    }
  // Only fire when a new message arrives, not when collapsed state changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  const handleCollapse = useCallback(() => {
    if (messagesContainerRef.current) rememberPosition(messagesContainerRef.current);
    setCollapsed(true);
  }, [rememberPosition]);

  const handleExpand = useCallback(() => {
    setCollapsed(false);
    setUnreadCount(0);
  }, []);

  const followNewMessages = useCallback(() => {
    userScrolledRef.current = false;
    savedScrollSnapshotRef.current = null;
  }, []);

  return {
    collapsed, handleCollapse, handleExpand, unreadCount,
    messagesContainerRef, handleScroll, visibleMessages, followNewMessages,
    showScrollBottom, hasNewMessagesBelow, scrollToBottomSmooth,
  };
}
