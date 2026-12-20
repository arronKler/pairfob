//! Fetching, checking and replacing the executable. Every network call goes
//! through `curl`, which the install script already requires; manifests are
//! trusted only after Ed25519 signature verification against the embedded
//! release public key, and artifacts only after size and SHA-256 verification.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::ed25519::{decode_public_key, verify_manifest_signature};
use super::manifest::{File, Manifest};
use super::version::Version;
use super::{RELEASE_PUBLIC_KEY_HEX, VERSION};

const MANIFEST_LIMIT: u64 = 1 << 20;
const SIGNATURE_LIMIT: u64 = 4096;
const MANIFEST_TIMEOUT_SECONDS: u64 = 20;
const ARTIFACT_TIMEOUT_SECONDS: u64 = 300;
const VERIFY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Updated {
    pub version: String,
    pub destination: PathBuf,
}

/// The download base is HTTPS, or plain HTTP only on the loopback interface.
/// It may carry a path (`https://dl.pairfob.com/desktop`), never credentials,
/// a query or a fragment.
pub fn allowed_base(raw: &str) -> bool {
    let raw = raw.trim().trim_end_matches('/');
    if raw.is_empty()
        || raw.contains('?')
        || raw.contains('#')
        || raw.contains('@')
        || raw.contains(char::is_whitespace)
        || raw.split('/').any(|part| part == "." || part == "..")
    {
        return false;
    }
    if let Some(rest) = raw.strip_prefix("https://") {
        return valid_authority(rest);
    }
    if let Some(rest) = raw.strip_prefix("http://") {
        return loopback_host(rest);
    }
    false
}

fn valid_authority(rest: &str) -> bool {
    let authority = rest.split('/').next().unwrap_or("");
    !authority.is_empty() && !authority.starts_with(':')
}

fn loopback_host(rest: &str) -> bool {
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(inside) = authority.strip_prefix('[') {
        inside.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

pub fn fetch_manifest(base: &str) -> Result<Manifest, String> {
    fetch_manifest_with_key(base, RELEASE_PUBLIC_KEY_HEX)
}

/// Fetches and verifies `release.json` + `release.json.sig` against an
/// explicit hex-encoded Ed25519 public key. Fails closed if the key is unset,
/// invalid, or the signature does not match the exact manifest bytes.
pub fn fetch_manifest_with_key(
    base: &str,
    public_key_hex: Option<&str>,
) -> Result<Manifest, String> {
    let _ = decode_public_key(public_key_hex)?;
    let manifest_bytes = curl_bytes(
        &format!("{base}/release.json"),
        MANIFEST_LIMIT,
        MANIFEST_TIMEOUT_SECONDS,
    )?;
    let signature_bytes = curl_bytes(
        &format!("{base}/release.json.sig"),
        SIGNATURE_LIMIT,
        MANIFEST_TIMEOUT_SECONDS,
    )?;
    verify_manifest_signature(public_key_hex, &manifest_bytes, &signature_bytes)?;
    Manifest::parse(&manifest_bytes)
}

/// The executable to replace, with symlinks resolved so an installed link keeps
/// pointing at the file that was actually updated.
pub fn current_executable() -> Result<PathBuf, String> {
    let path =
        std::env::current_exe().map_err(|error| format!("could not find Pairfob: {error}"))?;
    Ok(fs::canonicalize(&path).unwrap_or(path))
}

/// Download `target`, verify it, replace `dest`, and check that the new binary
/// runs and reports the manifest version. The previous executable is kept
/// beside it until the next update, so a failed check can restore it.
pub fn install(base: &str, dest: &Path, target: &str) -> Result<Updated, String> {
    install_with_current(base, dest, target, VERSION)
}

/// The same install with the running version supplied, so a test does not
/// depend on the version this test binary was built with.
pub fn install_with_current(
    base: &str,
    dest: &Path,
    target: &str,
    current: &str,
) -> Result<Updated, String> {
    install_with_options(base, dest, target, current, RELEASE_PUBLIC_KEY_HEX)
}

/// The same install with an explicit Ed25519 public key for tests.
pub fn install_with_key(
    base: &str,
    dest: &Path,
    target: &str,
    current: &str,
    public_key_hex: &str,
) -> Result<Updated, String> {
    install_with_options(base, dest, target, current, Some(public_key_hex))
}

fn install_with_options(
    base: &str,
    dest: &Path,
    target: &str,
    current: &str,
    public_key_hex: Option<&str>,
) -> Result<Updated, String> {
    let manifest = fetch_manifest_with_key(base, public_key_hex)?;
    let remote = manifest
        .version()
        .ok_or_else(|| "release manifest has no version".to_owned())?;
    if let Some(running) = Version::parse(current) {
        if remote <= running {
            return Err(format!(
                "{} is not newer than the running {current}",
                manifest.version
            ));
        }
    }
    let file = manifest
        .file(target)
        .ok_or_else(|| format!("no desktop build is published for {target}"))?;
    let name = format!("pairfob-desktop-{target}");
    let url = format!("{base}/{name}");
    // Two windows that both replace the executable can roll one install back
    // over the other, so the second refuses until the first lets go.
    let _lock = InstallLock::take(dest)?;
    let temporary = temporary_path(dest);
    let result = download_and_replace(&url, file, &manifest.version, &temporary, dest);
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    Ok(Updated {
        version: manifest.version,
        destination: dest.to_owned(),
    })
}

fn download_and_replace(
    url: &str,
    file: &File,
    version: &str,
    temporary: &Path,
    dest: &Path,
) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", dest.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("could not write next to {}: {error}", dest.display()))?;
    curl_file(url, file.size, ARTIFACT_TIMEOUT_SECONDS, temporary)?;
    let metadata = fs::metadata(temporary)
        .map_err(|error| format!("could not read the downloaded build: {error}"))?;
    if metadata.len() != file.size {
        return Err("the downloaded build has the wrong size".into());
    }
    let digest = sha256_file(temporary)?;
    if digest != file.sha256 {
        return Err("the downloaded build failed SHA-256 verification".into());
    }
    set_executable(temporary)?;
    replace(temporary, dest)?;
    if let Err(error) = verify_version(dest, version) {
        let backup = backup_path(dest);
        let _ = fs::remove_file(dest);
        return match restore_note(&backup, dest) {
            Some(note) => Err(format!("{error}{note}")),
            None => Err(error),
        };
    }
    Ok(())
}

fn replace(temporary: &Path, dest: &Path) -> Result<(), String> {
    let backup = backup_path(dest);
    if backup.exists() {
        let _ = fs::remove_file(&backup);
    }
    if dest.exists() {
        fs::rename(dest, &backup).map_err(|error| {
            format!(
                "could not move the current build aside at {}: {error}",
                dest.display()
            )
        })?;
    }
    if let Err(error) = fs::rename(temporary, dest) {
        let note = restore_note(&backup, dest).unwrap_or_default();
        return Err(format!(
            "could not install the new build at {}: {error}{note}",
            dest.display()
        ));
    }
    Ok(())
}

/// One install at a time across processes. The lock is a file beside the
/// executable; a lock whose owner is gone is cleared, because that install
/// died without finishing and its replacement never happened.
struct InstallLock {
    path: PathBuf,
}

impl InstallLock {
    fn take(dest: &Path) -> Result<Self, String> {
        let name = dest
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("pairfob-desktop");
        let path = dest.with_file_name(format!(".{name}.update-lock"));
        for _ in 0..2 {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => {
                    let _ = std::io::Write::write_all(
                        &mut file,
                        std::process::id().to_string().as_bytes(),
                    );
                    return Ok(Self { path });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let owner = fs::read_to_string(&path)
                        .ok()
                        .and_then(|text| text.trim().parse::<i32>().ok());
                    if owner.is_some_and(owner_alive) {
                        return Err("another Pairfob is installing this update".into());
                    }
                    let _ = fs::remove_file(&path);
                }
                Err(error) => return Err(format!("could not take the update lock: {error}")),
            }
        }
        Err("another Pairfob is installing this update".into())
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(unix)]
fn owner_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
fn owner_alive(_pid: i32) -> bool {
    false
}

fn backup_path(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("pairfob-desktop");
    dest.with_file_name(format!(".{name}.update-backup"))
}

fn restore(backup: &Path, dest: &Path) -> bool {
    backup.exists() && fs::rename(backup, dest).is_ok()
}

/// What a failed install says about the previous build. `None` means there was
/// no previous build to restore.
fn restore_note(backup: &Path, dest: &Path) -> Option<String> {
    if !backup.exists() {
        return None;
    }
    Some(if restore(backup, dest) {
        "; the previous build was restored".to_owned()
    } else {
        format!(
            "; the previous build could not be restored, and remains at {}",
            backup.display()
        )
    })
}

fn verify_version(dest: &Path, want: &str) -> Result<(), String> {
    let mut child = Command::new(dest)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("the new build did not run: {error}"))?;
    let stdout = child.stdout.take().map(read_in_background);
    let stderr = child.stderr.take().map(read_in_background);
    let deadline = Instant::now() + VERIFY_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("could not check the new build: {error}"));
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "the new build did not answer --version in time ({} seconds)",
                VERIFY_TIMEOUT.as_secs()
            ));
        }
        thread::sleep(Duration::from_millis(25));
    };
    let stdout = join_output(stdout);
    let _ = join_output(stderr);
    let text = String::from_utf8_lossy(&stdout);
    let got = text.split_whitespace().last().unwrap_or("");
    if status.success() && Version::parse(got) == Version::parse(want) {
        return Ok(());
    }
    Err(format!("the new build reported {got:?}, expected {want}"))
}

fn read_in_background(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.read_to_end(&mut bytes);
        bytes
    })
}

fn join_output(output: Option<thread::JoinHandle<Vec<u8>>>) -> Vec<u8> {
    output
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default()
}

pub fn relaunch(dest: &Path) -> Result<(), String> {
    Command::new(dest)
        .args(std::env::args_os().skip(1))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("could not start the updated build: {error}"))
}

fn temporary_path(dest: &Path) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let name = dest
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("pairfob-desktop");
    dest.with_file_name(format!(".{name}.update-{}-{stamp}", std::process::id()))
}

fn curl_bytes(url: &str, limit: u64, timeout_seconds: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    curl_into(url, limit, timeout_seconds, &mut out)?;
    Ok(out)
}

fn curl_file(url: &str, limit: u64, timeout_seconds: u64, dest: &Path) -> Result<(), String> {
    let mut file = fs::File::create(dest).map_err(|error| {
        format!(
            "could not write downloaded build to {}: {error}",
            dest.display()
        )
    })?;
    curl_into(url, limit, timeout_seconds, &mut file)
}

fn is_loopback_http(url: &str) -> bool {
    url.starts_with("http://") && allowed_base(url)
}

fn curl_into(
    url: &str,
    limit: u64,
    timeout_seconds: u64,
    sink: &mut dyn Write,
) -> Result<(), String> {
    let mut command = Command::new("curl");
    command
        .arg("--fail")
        .arg("--silent")
        .arg("--show-error")
        .arg("--location")
        .arg("--connect-timeout")
        .arg("10")
        .arg("--max-time")
        .arg(timeout_seconds.to_string())
        .arg("--max-filesize")
        .arg(limit.to_string());
    if url.starts_with("https://") {
        command.arg("--proto").arg("=https");
        command.arg("--proto-redir").arg("=https");
    } else if is_loopback_http(url) {
        command.arg("--proto").arg("=http,https");
        command.arg("--proto-redir").arg("=http,https");
    } else {
        return Err("the update base must be an HTTPS origin (HTTP only on loopback)".into());
    }
    command
        .arg("--url")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("curl is required to update Pairfob Desktop: {error}"))?;
    let stderr = child.stderr.take().map(read_in_background);
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "curl did not provide a response stream".to_owned())?;
    let mut total: u64 = 0;
    let mut buffer = [0u8; 64 * 1024];
    let mut stream_error: Option<String> = None;
    loop {
        match stdout.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                total = total.saturating_add(read as u64);
                if total > limit {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = join_output(stderr);
                    return Err(format!("download exceeded the {limit}-byte limit"));
                }
                if let Err(error) = sink.write_all(&buffer[..read]) {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = join_output(stderr);
                    return Err(format!("could not write the downloaded build: {error}"));
                }
            }
            Err(error) => {
                stream_error = Some(format!("could not read the downloaded build: {error}"));
                break;
            }
        }
    }
    let status = child
        .wait()
        .map_err(|error| format!("could not wait for curl: {error}"))?;
    let stderr = join_output(stderr);
    if let Some(error) = stream_error {
        return Err(error);
    }
    if status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&stderr);
    let detail: String = stderr.trim().chars().take(400).collect();
    Err(format!(
        "could not download {url}: {}",
        if detail.is_empty() {
            status.to_string()
        } else {
            detail
        }
    ))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path)
        .map_err(|error| format!("could not open the downloaded build: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("could not read the downloaded build: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(unix)]
fn set_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
        .map_err(|error| format!("could not make the downloaded build executable: {error}"))
}

#[cfg(not(unix))]
fn set_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_install_waits_for_the_first_and_a_dead_owner_is_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("pairfob-desktop");

        let first = InstallLock::take(&dest).expect("the first install takes the lock");
        assert!(
            InstallLock::take(&dest).is_err(),
            "a live owner keeps the second install out"
        );
        drop(first);
        let second = InstallLock::take(&dest).expect("the released lock is free");
        drop(second);

        let lock = dest.with_file_name(".pairfob-desktop.update-lock");
        fs::write(&lock, i32::MAX.to_string()).unwrap();
        assert!(!owner_alive(i32::MAX), "the probe pid is not running");
        let stale = InstallLock::take(&dest).expect("a dead owner's lock is cleared");
        drop(stale);
        assert!(!lock.exists(), "the lock is removed when it is released");
    }

    #[test]
    fn owner_alive_rejects_non_positive_pids_and_accepts_self() {
        assert!(!owner_alive(0));
        assert!(!owner_alive(-1));
        assert!(owner_alive(std::process::id() as i32));
        assert!(!owner_alive(i32::MAX));
    }
}
