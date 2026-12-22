import { describe, expect, it } from "vitest";
import {
    hasDistinctTranslation,
    ensureTurnMessage,
    getApprovalErrorMessage,
    getStreamingVisibleText,
    stripPlainTextFormatting,
    stripStreamingMarkup,
    updateTurnMessage,
    type ChatPanelMessage,
    type PendingTurnState,
} from "./turn-state";

function turn(overrides: Partial<PendingTurnState> = {}): PendingTurnState {
    return {
        turnId: "turn-1",
        messageIndex: null,
        rawText: "",
        visibleTextStarted: false,
        translationPending: false,
        tools: [],
        ...overrides,
    };
}

describe("chat turn state", () => {
    it("strips streamed control markup", () => {
        expect(stripStreamingMarkup("hello[TOOL_CALL:get_time|{}]world")).toBe("helloworld");
        expect(stripStreamingMarkup("hello[TRANSLATE:你好]")).toBe("hello");
    });

    it("strips escaped and regular bold markers from date and weekday replies", () => {
        expect(stripPlainTextFormatting("今天是 \\*\\*2026年9月21日，星期一\\*\\*。"))
            .toBe("今天是 2026年9月21日，星期一。");
        expect(stripPlainTextFormatting("今天是 **2026年9月21日**，**星期一**。"))
            .toBe("今天是 2026年9月21日，星期一。");
    });

    it("strips multiple bold segments without removing ordinary stars", () => {
        expect(stripPlainTextFormatting("\\*\\*日期\\*\\*：\\*\\*2026-09-21\\*\\*。"))
            .toBe("日期：2026-09-21。");
        expect(stripPlainTextFormatting("2**3** and unfinished **bold"))
            .toBe("2**3** and unfinished **bold");
        expect(stripPlainTextFormatting("**bold**suffix"))
            .toBe("boldsuffix");
        expect(stripPlainTextFormatting("今天是 \\*星期一\\*。"))
            .toBe("今天是 星期一。");
        expect(stripPlainTextFormatting("今天是 *星期一*。"))
            .toBe("今天是 星期一。");
        expect(stripPlainTextFormatting("2 * 3 = 6\n* 条目"))
            .toBe("2 * 3 = 6\n* 条目");
        expect(stripPlainTextFormatting("literal \\* star"))
            .toBe("literal \\* star");
    });

    it("preserves emphasis-like stars inside inline code spans", () => {
        expect(stripPlainTextFormatting("Use `*foo*` and `**bar**` literally"))
            .toBe("Use `*foo*` and `**bar**` literally");
        expect(stripPlainTextFormatting("Use **`foo`** and **before `*literal*` after**"))
            .toBe("Use `foo` and before `*literal*` after");
        expect(stripPlainTextFormatting("Regex /\\*foo\\*/ and glob *.config.*"))
            .toBe("Regex /\\*foo\\*/ and glob *.config.*");
        expect(stripPlainTextFormatting("Use glob foo.*bar* or src/*test*"))
            .toBe("Use glob foo.*bar* or src/*test*");
        expect(stripPlainTextFormatting("Use glob *a/b?* or *[0-9]*"))
            .toBe("Use glob *a/b?* or *[0-9]*");
        expect(stripPlainTextFormatting("Markdown *a/b* and *[today]*"))
            .toBe("Markdown a/b and [today]");
    });

    it("cleans emphasis markers split across streaming deltas after merging", () => {
        let accumulated = "";
        let visible = "";

        for (const delta of ["**", "weekday", "**"]) {
            accumulated += delta;
            const cleaned = getStreamingVisibleText(accumulated);
            expect(cleaned.startsWith(visible)).toBe(true);
            visible += cleaned.slice(visible.length);
        }

        expect(visible).toBe("weekday");
    });

    it("buffers unmatched emphasis without deleting ordinary streaming stars", () => {
        expect(getStreamingVisibleText("2 * 3")).toBe("2 * 3");
        expect(getStreamingVisibleText("2*3")).toBe("2*3");
        expect(getStreamingVisibleText("**unfinished")).toBe("");
        expect(getStreamingVisibleText("**unfinished**")).toBe("unfinished");
        expect(getStreamingVisibleText("Use `foo` and **unfinished"))
            .toBe("Use `foo` and ");
        expect(getStreamingVisibleText("Use `foo` and `bar` then **unfinished"))
            .toBe("Use `foo` and `bar` then ");
    });

    it("creates one assistant message for a turn", () => {
        const state = turn();
        const messages = ensureTurnMessage([], state);
        expect(messages).toEqual([{ role: "kokoro", text: "", turnId: "turn-1" }]);
        expect(state.messageIndex).toBe(0);
    });

    it("updates the active assistant message", () => {
        const messages: ChatPanelMessage[] = [{ role: "kokoro", text: "", turnId: "turn-1" }];
        const state = turn({ messageIndex: 0 });
        const next = updateTurnMessage(messages, state, (message) => ({ ...message, text: "hello" }));
        expect(next[0]?.text).toBe("hello");
    });

    it("keeps structured approval errors readable", () => {
        expect(getApprovalErrorMessage({
            code: "TOOL_APPROVAL_EXPIRED",
            message: "tool approval has expired",
        })).toBe("tool approval has expired");
    });
});

it("hides repeated translations while keeping distinct historical translations", () => {
    expect(hasDistinctTranslation("当然听说过，《Lemon》嘛。", "当然听说过，《Lemon》嘛。")).toBe(false);
    expect(hasDistinctTranslation("Hello world", " Hello\nworld ")).toBe(false);
    expect(hasDistinctTranslation("你好", "こんにちは")).toBe(true);
    expect(hasDistinctTranslation("你好", " ")).toBe(false);
});
