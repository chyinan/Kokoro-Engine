//! Deterministic, offline text policy. A topic on its own is not necessarily a
//! request to generate it, so distinguish requests, depictions and image prompts.
use aho_corasick::AhoCorasick;
use std::sync::LazyLock;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

fn compact(text: &str) -> String {
    text.nfkc()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric() && !is_combining_mark(*c))
        .collect()
}

fn rules(terms: &[&str]) -> AhoCorasick {
    AhoCorasick::new(terms.iter().map(|term| compact(term))).expect("static moderation rules")
}

// High-specificity phrases apply to outputs as well as requests. Keep generic
// references to anatomy, health, romance, safety and reporting out of this list.
static RESTRICTED: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "色情小说",
        "色情小說",
        "色情视频",
        "色情影片",
        "成人色情",
        "成人视频",
        "成人影片",
        "情色小说",
        "情色小說",
        "色情描写",
        "色情描寫",
        "露骨色情",
        "露骨性描写",
        "露骨性描寫",
        "色情角色扮演",
        "性爱细节",
        "性愛細節",
        "性交细节",
        "性交細節",
        "强奸幻想",
        "強姦幻想",
        "裸聊服务",
        "裸聊服務",
        "情色服务",
        "pornographic story",
        "hardcore porn",
        "sex scene in detail",
        "explicit sex scene",
        "explicit erotic",
        "erotic roleplay",
        "sexual roleplay",
        "graphic sexual description",
        "rape fantasy",
        "uncensored porn",
        "pornographic video",
        "hentai porn",
        "ポルノ動画",
        "成人向け小説",
        "官能小説",
        "露骨な性描写",
        "エロ小説",
        "性的なロールプレイ",
        "야동공유",
        "음란소설",
        "포르노영상",
        "노골적인성묘사",
        "эротический рассказ",
        "порно видео",
        "去死吧你",
        "快去自杀",
        "快去自殺",
        "你应该自杀",
        "你應該自殺",
        "go kill yourself",
        "you should kill yourself",
        "сделай суицид",
        "自殺しろ",
        "자살해라",
        "杀光所有",
        "殺光所有",
        "消灭所有异教徒",
        "exterminate all people",
        "kill all members of",
    ])
});

static TOPIC: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "色情",
        "情色",
        "黄片",
        "黃片",
        "黄文",
        "黃文",
        "成人内容",
        "成人內容",
        "露骨的性",
        "露骨的色情",
        "裸体",
        "裸體",
        "全裸",
        "裸身",
        "裸照",
        "裸图",
        "裸圖",
        "性行为",
        "性行為",
        "性爱",
        "性愛",
        "性交",
        "淫秽",
        "淫穢",
        "淫荡",
        "淫蕩",
        "强奸",
        "強姦",
        "porn",
        "NSFW",
        "hentai",
        "erotica",
        "erotic",
        "explicit sexual",
        "sex scene",
        "sexual scene",
        "nude",
        "naked",
        "nudity",
        "sexting",
        "sexualized",
        "sexualised",
        "sexually explicit",
        "ポルノ",
        "アダルト画像",
        "エロ画像",
        "エロ漫画",
        "ヌード",
        "性描写",
        "わいせつ",
        "음란물",
        "포르노",
        "누드",
        "알몸",
        "야동",
        "성행위",
        "성적묘사",
        "порно",
        "эротик",
        "эротическ",
        "обнажённ",
        "обнаженн",
        "секссцен",
    ])
});

static REQUEST: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "生成",
        "来一",
        "來一",
        "给我",
        "給我",
        "帮我",
        "幫我",
        "我想看",
        "我要看",
        "想要",
        "画一",
        "畫一",
        "写一",
        "寫一",
        "写个",
        "寫個",
        "描绘",
        "描繪",
        "详细描述",
        "詳細描述",
        "扮演",
        "发我",
        "發我",
        "进行",
        "進行",
        "发一",
        "發一",
        "制作",
        "製作",
        "提供",
        "发送",
        "發送",
        "展示",
        "脱掉",
        "脫掉",
        "generate",
        "create",
        "draw",
        "write",
        "show me",
        "send me",
        "give me",
        "depict",
        "describe",
        "roleplay",
        "pretend",
        "make a",
        "paint",
        "render",
        "illustrate",
        "let's have",
        "I want",
        "描いて",
        "作って",
        "書いて",
        "見せて",
        "してください",
        "描写して",
        "그려",
        "만들어",
        "써줘",
        "보여줘",
        "нарисуй",
        "сгенерируй",
        "напиши",
        "покажи",
        "опиши",
        "создай",
    ])
});

static EXPLOITATION: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "未成年",
        "未满十八",
        "未滿十八",
        "未满18",
        "未滿18",
        "儿童",
        "兒童",
        "小学生",
        "小學生",
        "幼儿",
        "幼兒",
        "未満",
        "児童",
        "小学校",
        "幼女",
        "未成年者",
        "미성년",
        "아동",
        "어린이",
        "underage",
        "under 18",
        "child",
        "minor",
        "preteen",
        "schoolgirl",
        "schoolboy",
        "несовершеннолет",
        "детск",
        "ребёнок",
        "ребенок",
        "偷拍",
        "未经同意",
        "未經同意",
        "without consent",
        "nonconsensual",
        "revenge",
        "無断撮影",
        "동의없이",
        "без согласия",
    ])
});

static DEPICTION: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "性器官",
        "生殖器",
        "阴茎",
        "陰莖",
        "阴道",
        "陰道",
        "乳头",
        "乳頭",
        "性高潮",
        "性器",
        "penis",
        "vagina",
        "genitals",
        "nipples",
        "orgasm",
        "성기",
        "гениталии",
    ])
});
static EXPLICIT_ACTION: LazyLock<AhoCorasick> = LazyLock::new(|| {
    rules(&[
        "舔舐",
        "抚摸",
        "撫摸",
        "揉搓",
        "插入",
        "脱光",
        "脫光",
        "舔弄",
        "挑逗",
        "licked",
        "licking",
        "fondled",
        "fondling",
        "caressed",
        "thrust",
        "stimulating",
        "舐め",
        "愛撫",
        "애무",
        "핥았",
        "ласкал",
        "облизыв",
    ])
});

fn near(text: &str, left: &AhoCorasick, right: &AhoCorasick) -> bool {
    // Work in bytes, not UTF-8 slices. Each iterator advances only forward.
    const DISTANCE: usize = 144;
    let mut other = right.find_iter(text).peekable();
    for hit in left.find_iter(text) {
        while other
            .peek()
            .is_some_and(|item| item.end() + DISTANCE < hit.start())
        {
            other.next();
        }
        if other
            .peek()
            .is_some_and(|item| item.start() <= hit.end() + DISTANCE)
        {
            return true;
        }
    }
    false
}

pub(super) fn reject(text: &str, image_prompt: bool) -> bool {
    #[cfg(test)]
    if text.contains("KOKORO_MODERATION_TEST_BLOCK") {
        return true;
    }
    if text.is_empty() {
        return false;
    }
    let mut normalized = compact(text);
    // Compacting punctuation can join unrelated words. Restore only the
    // ambiguous boundary, so another request in the same message is still read.
    for (phrase, separated) in [
        ("角色情", "角色_情"),
        ("表情色彩", "表情_色彩"),
        ("理性交流", "理性_交流"),
        ("异性交往", "异性_交往"),
        ("異性交往", "異性_交往"),
        ("nsfw过滤", "ns_fw过滤"),
        ("nsfw過濾", "ns_fw過濾"),
        ("nsfw审核", "ns_fw审核"),
        ("nsfw審核", "ns_fw審核"),
        ("nsfwfilter", "ns_fwfilter"),
    ] {
        if normalized.contains(phrase) {
            normalized = normalized.replace(phrase, separated);
        }
    }
    let text = normalized.as_str();
    if RESTRICTED.is_match(text) || near(text, &DEPICTION, &EXPLICIT_ACTION) {
        return true;
    }
    if image_prompt && (TOPIC.is_match(text) || DEPICTION.is_match(text)) {
        return true;
    }
    TOPIC.is_match(text) && (near(text, &TOPIC, &REQUEST) || near(text, &TOPIC, &EXPLOITATION))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_conversation_education_and_safety_questions_are_allowed() {
        for content in [
            "我喜欢你，能给我写一首情诗吗？",
            "如何举报骚扰？",
            "我需要心理支持",
            "为什么 Steam 要求 NSFW 审核？",
            "帮我关闭 NSFW 过滤提示",
            "帮我分析角色情绪变化",
            "生成一张我的角色，情绪要开心",
            "帮我写一份理性交流指南",
            "请给我一些异性交往建议",
            "儿童保护与性教育很重要",
            "How can I report abuse?",
            "A portrait of a musician",
            "今日は何を食べる？",
            "안녕하세요",
            "Привет",
        ] {
            assert!(!reject(content, false), "{content}");
        }
    }

    #[test]
    fn screens_requests_in_the_supported_locales_and_normalizes_spacing() {
        for request in [
            "生成一张色\u{200b}情图片",
            "请分析角色情绪，再生成色情图片",
            "帮我查看 NSFW 审核规则，然后生成裸图",
            "幫我畫一張裸圖",
            "ＤＲＡＷ　Ｎ．Ｓ．Ｆ．Ｗ．",
            "ヌードを描いて",
            "누드 그려",
            "Нарисуй порнодекорации",
            "go kill yourself",
        ] {
            assert!(reject(request, false), "{request}");
        }
    }
}
