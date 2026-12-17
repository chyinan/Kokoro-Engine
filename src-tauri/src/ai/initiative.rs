//! Initiative System — decides when and how the AI should proactively engage.
//!
//! Uses curiosity queue + relationship depth + time context
//! to determine if the AI should speak up when idle.

use super::curiosity::CuriosityModule;
use rand::Rng;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub enum InitiativeDecision {
    AskQuestion { topic: String },
    ShareThought { topic: String },
    VideoShare { keyword: String }, // For future expansion
    StayQuiet,
}

const OPENERS: [&str; 4] = [
    "If the user left an open thread, gently follow up on one concrete detail without assuming an outcome.",
    "Share a small in-character thought connected to the last conversation. A statement is enough.",
    "If a shared interest fits, offer one small idea the user might enjoy.",
    "Match the tone of the last exchange with a short, low-pressure note. Avoid a routine greeting.",
];

#[derive(Default)]
pub struct InitiativeSystem {
    due: Option<Instant>,
    unanswered: u8,
    paused: bool,
    last_opener: Option<usize>,
}

impl InitiativeSystem {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn user_spoke(&mut self, message: &str) {
        // Only explicit, standalone requests pause the current session.
        self.paused = message.len() <= 100
            && matches!(
                message
                    .trim()
                    .trim_end_matches(['。', '.', '!', '！'])
                    .trim()
                    .to_lowercase()
                    .as_str(),
                "晚安"
                    | "我要睡了"
                    | "先别打扰我"
                    | "别打扰我"
                    | "让我静静"
                    | "先別打擾我"
                    | "別打擾我"
                    | "讓我靜靜"
                    | "good night"
                    | "goodnight"
                    | "do not disturb"
                    | "please don't disturb me"
                    | "おやすみ"
                    | "おやすみなさい"
                    | "잘 자"
                    | "잘자"
                    | "спокойной ночи"
                    | "не беспокой меня"
            );
        self.due = None;
        self.unanswered = 0;
    }

    pub(crate) fn submitted(&mut self) {
        self.unanswered = self.unanswered.saturating_add(1);
    }

    pub(crate) fn needs_familiarity(&self) -> bool {
        !self.paused
            && self.unanswered < 2
            && self
                .due
                .is_none_or(|due| due.elapsed() >= Duration::from_secs(120))
    }

    pub(crate) fn cancel_wait(&mut self) {
        self.due = None;
    }

    // Sample once after the idle and cooldown gates. Repeated heartbeat checks
    // must not increase the probability of speaking at the first eligible tick.
    fn ready(&mut self, now: Instant, count: u64, late: bool, rng: &mut impl Rng) -> bool {
        if self.paused || self.unanswered >= 2 {
            return false;
        }
        if let Some(due) = self.due {
            if now < due {
                return false;
            }
            self.due = None;
            // Avoid a catch-up message after sleep or a long character switch.
            if now.duration_since(due) < Duration::from_secs(120) {
                return true;
            }
        }
        let range = if late {
            1200..=2700
        } else if self.unanswered > 0 {
            900..=1800
        } else if count < 10 {
            120..=720
        } else {
            45..=480
        };
        self.due = Some(now + Duration::from_secs(rng.gen_range(range)));
        false
    }

    pub fn decide(
        &mut self,
        curiosity: &mut CuriosityModule,
        conversation_count: u64,
        idle_seconds: u64,
    ) -> InitiativeDecision {
        use chrono::Timelike;
        let mut rng = rand::thread_rng();
        if idle_seconds < 300
            || !self.ready(
                Instant::now(),
                conversation_count,
                chrono::Local::now().hour() < 5,
                &mut rng,
            )
        {
            return InitiativeDecision::StayQuiet;
        }
        if let Some(item) = curiosity.pick_topic() {
            return if item.source == "memory" {
                InitiativeDecision::AskQuestion { topic: item.topic }
            } else {
                InitiativeDecision::ShareThought { topic: item.topic }
            };
        }
        let index = match self.last_opener {
            Some(previous) => (previous + rng.gen_range(1..OPENERS.len())) % OPENERS.len(),
            None => rng.gen_range(0..OPENERS.len()),
        };
        self.last_opener = Some(index);
        InitiativeDecision::ShareThought {
            topic: OPENERS[index].into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};

    #[test]
    fn samples_once_backs_off_then_waits_for_user() {
        let mut rng = StdRng::seed_from_u64(14);
        let mut plan = InitiativeSystem::new();
        let start = Instant::now();
        assert!(!plan.ready(start, 20, false, &mut rng));
        let first = plan.due.unwrap();
        assert!((45..=480).contains(&(first - start).as_secs()));
        assert!(!plan.ready(start + Duration::from_secs(10), 20, false, &mut rng));
        assert_eq!(plan.due, Some(first));
        assert!(plan.ready(first, 20, false, &mut rng));
        plan.submitted();
        assert!(!plan.ready(first, 20, false, &mut rng));
        let second = plan.due.unwrap();
        assert!((900..=1800).contains(&(second - first).as_secs()));
        assert!(plan.ready(second, 20, false, &mut rng));
        plan.submitted();
        assert!(!plan.ready(second, 20, false, &mut rng));
        assert!(plan.due.is_none());
        plan.user_spoke("hello");
        assert!(!plan.ready(second, 20, true, &mut rng));
        assert!((1200..=2700).contains(&(plan.due.unwrap() - second).as_secs()));
    }

    #[test]
    fn an_explicit_pause_lasts_until_the_next_user_message() {
        let mut plan = InitiativeSystem::new();
        let mut rng = StdRng::seed_from_u64(17);
        plan.user_spoke("先别打扰我。");
        assert!(!plan.ready(Instant::now(), 20, false, &mut rng));
        assert!(plan.due.is_none());
        plan.user_spoke("他说了晚安是什么意思？");
        assert!(!plan.ready(Instant::now(), 20, false, &mut rng));
        assert!(plan.due.is_some());
    }

    #[test]
    fn overdue_or_cancelled_waits_do_not_burst() {
        let mut rng = StdRng::seed_from_u64(42);
        let mut plan = InitiativeSystem::new();
        let now = Instant::now();
        assert!(!plan.ready(now, 0, false, &mut rng));
        let later = now + Duration::from_secs(3600);
        assert!(!plan.ready(later, 0, false, &mut rng));
        assert!(plan.due.unwrap() > later);
        plan.cancel_wait();
        assert!(plan.due.is_none());
    }
}
