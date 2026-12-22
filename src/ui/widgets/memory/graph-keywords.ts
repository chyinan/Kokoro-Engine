/// <reference lib="es2022.intl" />
import type { Tokenizer } from "kuromojin";

// Common stopwords to filter out
const STOPWORDS = new Set([
    "the", "be", "to", "of", "and", "a", "in", "that", "have", "i", "it", "for", "not", "on", "with", "he", "as", "you", "do", "at",
    "this", "but", "his", "by", "from", "they", "we", "say", "her", "she", "or", "an", "will", "my", "one", "all", "would", "there",
    "their", "what", "so", "up", "out", "if", "about", "who", "get", "which", "go", "me", "when", "make", "can", "like", "time", "no",
    "just", "know", "take", "people", "into", "year", "your", "good", "some", "could", "them", "see", "other", "than", "then", "now",
    "look", "only", "come", "its", "over", "think", "also", "back", "after", "use", "two", "how", "our", "work", "first", "well", "way",
    "even", "new", "want", "because", "any", "these", "give", "day", "most", "us", "is", "am", "are", "was", "were",
    // 中文停用词
    "的", "了", "是", "在", "我", "有", "和", "就", "不", "人", "都", "一", "个", "上", "也", "很", "到", "说", "要",
    "去", "你", "会", "着", "没有", "看", "好", "自己", "这", "他", "她", "吗", "什么", "那", "里", "吧", "啊", "呢",
    "哦", "嗯", "嘿", "哈", "呀", "哇", "唉", "哎", "喔", "嗨", "哟", "咦", "嗯嗯", "嘿嘿",
    "因为", "所以", "但是", "然后", "如果", "虽然", "已经", "可以", "这个", "那个", "一个", "没有", "知道",
]);

export const hasKana = (text: string) => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
const nouns = new Set(["一般", "固有名詞", "サ変接続", "形容動詞語幹"]);
const hiragana = /^\p{Script=Hiragana}+$/u;
const word = /^[\p{L}\p{M}ー]+[\p{L}\p{N}\p{M}ー]*$/u;
const usable = (value: string) => value.length >= 2 && word.test(value) && !STOPWORDS.has(value);

function japanese(text: string, tokenizer: Tokenizer): string[] {
    const result: string[] = [];
    for (const token of tokenizer.tokenizeForSentence(text)) {
        if (token.pos !== "名詞" || !nouns.has(token.pos_detail_1)) continue;
        // Retain the spelling used by the memory so clicking a node can search it.
        const value = token.surface_form.toLowerCase();
        if (!usable(value)) continue;
        if (hiragana.test(value) && token.pos_detail_1 !== "固有名詞" &&
            (token.word_type !== "KNOWN" || value.length < 3)) continue;
        result.push(value);
    }
    return result;
}

const segments = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

export function extractKeywords(text: string, tokenizer?: Tokenizer): string[] {
    return text.split(/[。！？!?；;\n]+/u).flatMap(sentence => {
        const jp = hasKana(sentence);
        if (jp && tokenizer) return japanese(sentence, tokenizer);
        const clean = sentence.toLowerCase().replace(/[_|/·•–—-]+/g, " ");
        if (!segments) return (clean.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter(value =>
            usable(value) && !/\p{Script=Hiragana}/u.test(value));
        return Array.from(segments.segment(clean)).filter(part => part.isWordLike)
            .map(part => part.segment).filter(value => usable(value) && (!jp || !/\p{Script=Hiragana}/u.test(value)));
    });
}
