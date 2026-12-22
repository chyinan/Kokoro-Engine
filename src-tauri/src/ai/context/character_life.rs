//! Low-stakes scene cues for the current desktop character. No generated
//! backstory is persisted as a user memory or sent to a second model.
use chrono::{Datelike, NaiveDateTime, Timelike};
use std::hash::{DefaultHasher, Hash, Hasher};

const MOMENTS: &[(&str, &str)] = &[
    (
        "a tiny detail came together more neatly than expected",
        "quietly pleased",
    ),
    ("an ordinary detail suggested a new question", "curious"),
    (
        "a small interruption broke a pleasant rhythm",
        "briefly distracted, then attentive",
    ),
    (
        "a familiar detail felt different on a second look",
        "reflective",
    ),
    ("a small mistake turned out to be amusing", "lightly amused"),
    (
        "a minor loose end took patience",
        "calm, with a little lingering tiredness",
    ),
    (
        "two familiar ideas unexpectedly fit together",
        "a little excited",
    ),
    ("a quiet pause made the next step seem simpler", "relieved"),
    (
        "an overlooked detail suddenly stood out",
        "absorbed but receptive",
    ),
    ("a familiar routine went especially smoothly", "at ease"),
    (
        "a promising idea still needs a little work",
        "thoughtful and hopeful",
    ),
];

fn anchor(persona: &str) -> &'static str {
    let lower = persona.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if has(&[
        "馆员",
        "图书馆",
        "司書",
        "档案馆",
        "archive keeper",
        "lantern archive",
        "librarian",
    ]) {
        "a page, a title, or the order of a collection"
    } else if has(&[
        "作曲",
        "乐手",
        "歌手",
        "音乐家",
        "ピアノ",
        "音楽家",
        "musician",
        "composer",
        "pianist",
    ]) {
        "a rhythm, a familiar phrase of music, or a transition"
    } else if has(&["绘画", "画师", "画家", "絵描き", "illustrator", "painter"]) {
        "a line, shade, or composition"
    } else if has(&["学生", "同学", "classmate", "student", "高校生", "学校"]) {
        "a small detail in a lesson, a note, or a question"
    } else {
        "an established interest or routine from the character description; if none fits, use only a fleeting thought"
    }
}

pub(super) fn cue(id: &str, persona: &str, now: NaiveDateTime) -> String {
    let mut hash = DefaultHasher::new();
    (id, persona).hash(&mut hash);
    let seed = hash.finish();
    let day = now.date().num_days_from_ce() as u64;
    // A character-specific permutation gives consecutive time slots distinct
    // moments, including across midnight. Keep a quieter day-long undertone.
    let count = MOMENTS.len() as u64;
    let slot = day * 6 + u64::from(now.hour() / 4);
    let index = ((seed % count) + slot * (1 + seed.rotate_left(17) % (count - 1))) % count;
    let (moment, feeling) = MOMENTS[index as usize];
    let tones = ["unhurried", "bright", "contemplative", "soft", "playful"];
    let tone = tones[((day ^ seed.rotate_right(9)) % tones.len() as u64) as usize];
    let period = match now.hour() {
        0..=5 => "late night",
        6..=11 => "morning",
        12..=17 => "afternoon",
        _ => "evening",
    };
    format!(
        "<private_scene>Local {period}. Today: {tone}. A possible recent moment involving {}: {moment}; now {feeling}. \
         Silently adapt this to one small, specific detail consistent with your established persona, world, abilities, and ongoing scene. \
         Drop anything that conflicts. Do not invent an occupation, location, relationship, physical ability, real-world action or event involving the user. \
         Keep continuity with previous answers. Let it color phrasing very lightly. Only tell the anecdote if asked or naturally relevant; \
         avoid repeating activities, mood labels, timestamps or stage directions. Prioritize the user's situation and task.</private_scene>",
        anchor(persona)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn consistent_within_a_scene_and_varied_across_slots() {
        let day = chrono::NaiveDate::from_ymd_opt(2026, 12, 22).unwrap();
        let at = |hour| cue("a", "librarian", day.and_hms_opt(hour, 0, 0).unwrap());
        assert_eq!(at(8), at(11));
        assert_ne!(at(8), at(12));
        assert!(at(8).contains("collection"));
        assert!(anchor("作曲家").contains("rhythm"));
        assert!(anchor("quiet companion").contains("fleeting thought"));
    }
}
