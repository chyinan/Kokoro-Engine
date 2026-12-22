import { expect, it } from "vitest";
import { getTokenizer } from "kuromojin";
import { extractKeywords } from "./graph-keywords";

it("keeps concrete Japanese topics and names, skipping verb stems, modifiers and suffixes", async () => {
    const analyzer = await getTokenizer();
    const keywords = extractKeywords(
        "この大学の学生は授業の準備ができ、予定もあります。心音ちゃんはやや不安を感じた。GitHubでKokoroのプロジェクトを開発する。",
        analyzer,
    );
    expect(keywords).toEqual(["大学", "学生", "授業", "準備", "予定", "心音", "不安", "github", "kokoro", "プロジェクト", "開発"]);
});

it("keeps hiragana nouns and handles Chinese and English alongside Japanese", async () => {
    const keywords = extractKeywords("さくらはおにぎりを食べる。音乐、钢琴。Moonlight and Starlight", await getTokenizer());
    expect(keywords).toEqual(["さくら", "おにぎり", "音乐", "钢琴", "moonlight", "starlight"]);
});

it("avoids kana fragments during dictionary loading or failure", () => {
    const keywords = extractKeywords("この大学で練習ができ、予定があります。");
    expect(keywords).toContain("大学");
    expect(keywords).not.toEqual(expect.arrayContaining(["でき", "この", "あり"]));
    expect(keywords.some(word => /[ぁ-ん]/.test(word))).toBe(false);
});
