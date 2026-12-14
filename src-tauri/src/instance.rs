// One MiniVault at a time (app.requestSingleInstanceLock and 'second-instance' in main.ts).
//
// The running app listens on a loopback port and writes it, with a random token, to
// `instance.json` in its settings folder. A second start (Windows starts one for every clicked
// minivault:// link) hands its link to the running app and quits. Nothing outside this computer
// can connect: the port is on 127.0.0.1 only, and the token must match.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub enum Claim {
    /// This is the only MiniVault: it keeps the listener and takes links handed to it.
    First(Option<TcpListener>),
    /// Another MiniVault runs and took the link (if any): quit.
    Handed,
}

fn file(user_data: &Path) -> PathBuf {
    user_data.join("instance.json")
}

/// 128 bits from the system's random source (a hash of the time as a fallback if it fails).
fn random_token() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        b[..8].copy_from_slice(&h.finish().to_le_bytes());
        let mut h2 = RandomState::new().build_hasher();
        h2.write_u64(u64::from_le_bytes(b[..8].try_into().unwrap_or_default()));
        b[8..].copy_from_slice(&h2.finish().to_le_bytes());
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Hands `link` to a running MiniVault. True when one took it.
fn hand_over(user_data: &Path, link: Option<&str>) -> bool {
    let Ok(text) = std::fs::read_to_string(file(user_data)) else { return false };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return false };
    let (Some(port), Some(token)) = (v["port"].as_u64(), v["token"].as_str()) else { return false };
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port as u16));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else { return false };
    // The port is open, so a MiniVault runs; it answers once its window is set up, which can take a
    // while just after it started (seen in CI). A copy that is gone refuses the connection at once.
    let _ = s.set_read_timeout(Some(Duration::from_secs(20)));
    let link = link.unwrap_or("").replace(['\r', '\n'], "");
    if writeln!(s, "{token}\n{link}").is_err() {
        return false;
    }
    let mut answer = String::new();
    let took = BufReader::new(s).read_line(&mut answer).is_ok() && answer.trim() == "ok";
    if !took {
        eprintln!("the running MiniVault did not take the start (answer {:?}); starting another", answer.trim());
    }
    took
}

/// Becomes the running MiniVault, or hands `link` to the one already running.
pub fn claim(user_data: &Path, link: Option<&str>) -> Claim {
    if hand_over(user_data, link) {
        return Claim::Handed;
    }
    let listener = match TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) {
        Ok(l) => l,
        // Cannot listen: run anyway (a link then starts a second copy, as before this existed).
        Err(e) => {
            eprintln!("could not listen for other starts: {e}");
            return Claim::First(None);
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let token = random_token();
    let _ = std::fs::create_dir_all(user_data);
    let body = serde_json::json!({ "port": port, "token": token, "pid": std::process::id() }).to_string();
    if let Err(e) = std::fs::write(file(user_data), body) {
        eprintln!("could not write {}: {e}", file(user_data).display());
    }
    TOKEN.set(token).ok();
    Claim::First(Some(listener))
}

static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Takes links from later starts, for as long as the app runs: `on_start(link)` for each (an
/// empty link = just show the window).
pub fn serve(listener: TcpListener, on_start: impl Fn(Option<String>) + Send + Sync + 'static) {
    let token = TOKEN.get().cloned().unwrap_or_default();
    let on_start = std::sync::Arc::new(on_start);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            // Each start on its own thread, so a connection that waits holds back no other.
            let (token, on_start) = (token.clone(), on_start.clone());
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                // A token and a link: never more than 8 kB, whatever is sent.
                let mut reader = BufReader::new(std::io::Read::take(&stream, 8 * 1024));
                let (mut got, mut link) = (String::new(), String::new());
                if reader.read_line(&mut got).is_err() || got.trim() != token || token.is_empty() {
                    return;
                }
                let _ = reader.read_line(&mut link);
                let _ = (&stream).write_all(b"ok\n");
                let link = link.trim();
                on_start((!link.is_empty()).then(|| link.to_string()));
            });
        }
    });
}

/// Forgets the port when the app quits, so the next start does not wait for it.
pub fn release(user_data: &Path) {
    let _ = std::fs::remove_file(file(user_data));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_start_hands_its_link_to_the_first() {
        let dir = std::env::temp_dir().join(format!("mv2-instance-{}", random_token()));
        let Claim::First(Some(listener)) = claim(&dir, None) else { panic!("the first start must run") };
        let (tx, rx) = std::sync::mpsc::channel();
        // The first is still setting up its window and only answers after 3 s (seen in CI): the
        // second start waits for it instead of starting a copy of its own.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            serve(listener, move |l| tx.send(l).unwrap());
        });
        assert!(matches!(claim(&dir, Some("minivault://open?vault=a/b&file=x")), Claim::Handed));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap().as_deref(), Some("minivault://open?vault=a/b&file=x"));
        assert!(matches!(claim(&dir, None), Claim::Handed));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), None);
        // A wrong token is ignored.
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(file(&dir)).unwrap()).unwrap();
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, v["port"].as_u64().unwrap() as u16)).unwrap();
        writeln!(s, "wrong\nminivault://x").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());
        release(&dir);
        // Nobody listens any more: a new start runs.
        assert!(matches!(claim(&dir, None), Claim::First(_)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
