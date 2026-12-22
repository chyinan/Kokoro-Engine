//! Desktop probes use fixed system commands without shell interpolation.
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::{
    io,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use std::io;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn output(program: &str, args: &[&str]) -> io::Result<String> {
    let mut child = Command::new(program)
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    let result = child.wait_with_output()?;
    if !result.status.success() {
        return Err(io::Error::other("media or system service unavailable"));
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().to_owned())
}

#[cfg(target_os = "linux")]
pub fn song() -> io::Result<String> {
    let tracks = output(
        "playerctl",
        &[
            "--all-players",
            "metadata",
            "--format",
            "{{status}}\t{{title}}\t{{artist}}",
        ],
    )?;
    Ok(playing(&tracks))
}

#[cfg(any(target_os = "linux", test))]
fn playing(tracks: &str) -> String {
    tracks
        .lines()
        .find_map(|line| {
            let mut fields = line.splitn(3, '\t');
            if fields.next()? != "Playing" {
                return None;
            }
            let title = fields.next()?.trim();
            let artist = fields.next().unwrap_or_default().trim();
            if title.is_empty() {
                None
            } else if artist.is_empty() {
                Some(title.to_owned())
            } else {
                Some(format!("{title} — {artist}"))
            }
        })
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub fn song() -> io::Result<String> {
    output(
        "/usr/bin/osascript",
        &[
            "-l",
            "JavaScript",
            "-e",
            r#"
function run() {
    for (const name of ["Music", "Spotify"]) {
        let app;
        try { app = Application(name); } catch (_) { continue; }
        if (!app.running() || app.playerState() !== "playing") continue;
        const track = app.currentTrack;
        return [track.name(), track.artist()].filter(Boolean).join(" — ");
    }
    return "";
}
"#,
        ],
    )
}

#[cfg(target_os = "linux")]
pub fn system_load() -> io::Result<String> {
    fn sample() -> io::Result<(u64, u64)> {
        let contents = std::fs::read_to_string("/proc/stat")?;
        let data = contents
            .lines()
            .next()
            .unwrap_or_default()
            .split_whitespace()
            .skip(1)
            .take(8)
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| io::ErrorKind::InvalidData)?;
        if data.len() < 5 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok((data[3] + data[4], data.iter().sum()))
    }
    let (idle, total) = sample()?;
    thread::sleep(Duration::from_millis(450));
    let (idle2, total2) = sample()?;
    let delta = total2.saturating_sub(total).max(1);
    let cpu = 100 * delta.saturating_sub(idle2.saturating_sub(idle)) / delta;
    let info = std::fs::read_to_string("/proc/meminfo")?;
    let field = |key: &str| {
        info.lines()
            .find_map(|line| {
                line.strip_prefix(key)?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
            .ok_or(io::ErrorKind::InvalidData)
    };
    let total = field("MemTotal:")?.max(1);
    let ram = 100 * total.saturating_sub(field("MemAvailable:")?) / total;
    Ok(format!("CPU   {cpu}%     RAM   {ram}%"))
}

#[cfg(target_os = "macos")]
pub fn system_load() -> io::Result<String> {
    apple_load(&output("/usr/bin/top", &["-l", "2", "-s", "1", "-n", "0"])?)
}

#[cfg(any(target_os = "macos", test))]
fn apple_load(report: &str) -> io::Result<String> {
    let last = |key: &str| {
        report
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(key))
            .ok_or(io::ErrorKind::InvalidData)
    };
    let idle = last("CPU usage:")?
        .split(',')
        .next_back()
        .and_then(|v| v.trim().split('%').next()?.parse::<f64>().ok())
        .ok_or(io::ErrorKind::InvalidData)?;
    let used = last("PhysMem:")?
        .split_whitespace()
        .next()
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(format!("CPU   {:.0}%     RAM   {used}", 100.0 - idle))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn active_track_only() {
        assert_eq!(playing("Paused\tOther\tName\nPlaying\tBlue\tA"), "Blue — A");
        assert!(playing("Stopped\tBlue\tA").is_empty());
    }
    #[test]
    fn latest_mac_sample() {
        let data="CPU usage: 0% user, 0% sys, 100% idle\nPhysMem: 1G used\nCPU usage: 8.5% user, 3.5% sys, 88.0% idle\nPhysMem: 12G used (2G wired), 1G unused.";
        assert_eq!(apple_load(data).unwrap(), "CPU   12%     RAM   12G");
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_live_load() {
        assert!(system_load().unwrap().contains("RAM"));
    }
}
