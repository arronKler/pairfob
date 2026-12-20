//! The desktop updater against a local release channel: version ordering,
//! Ed25519 manifest signature verification, byte caps, and replacing a fake
//! executable.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use pairfob_desktop::update::{
    self, fetch_manifest_with_key, install_with_current, install_with_key, Manifest, Version,
    MAX_ARTIFACT,
};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

/// Test keypair matching `cmd/pairfob/update_test.go` (`Sha256("pairfob updater tests")`).
const TEST_SEED_HEX: &str = "2a9b09a1a87d8a561e82dcc2d34bbc6b1671ea22faeda61e73df8b7b091a13ff";
const TEST_PUBLIC_KEY_HEX: &str =
    "9d841b5e6ece3e82895e235fa6ca7d5391d03bd81b527607141472a82b646784";
const OTHER_PUBLIC_KEY_HEX: &str =
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

struct Channel {
    base: String,
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

#[derive(Clone)]
struct ChannelConfig {
    manifest: String,
    signature: Option<String>,
    artifact_path: String,
    artifact: Vec<u8>,
    chunked_artifact: bool,
}

impl Channel {
    fn start(version: &str, target: &str, artifact: Vec<u8>) -> Self {
        let body = manifest(version, target, &artifact);
        Self::start_with_manifest(body, target, artifact)
    }

    fn start_with_manifest(manifest: String, target: &str, artifact: Vec<u8>) -> Self {
        let signature = Some(test_signer::sign_hex_seed(
            TEST_SEED_HEX,
            manifest.as_bytes(),
        ));
        Self::start_custom(ChannelConfig {
            manifest,
            signature,
            artifact_path: format!("/desktop/pairfob-desktop-{target}"),
            artifact,
            chunked_artifact: false,
        })
    }

    fn start_custom(config: ChannelConfig) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker = thread::spawn(move || {
            while !worker_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => serve(stream, &config),
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        Self {
            base: format!("http://{address}/desktop"),
            address,
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for Channel {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(self.address);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn serve(mut stream: TcpStream, config: &ChannelConfig) {
    // macOS accept inherits the listener's nonblocking flag. Read in blocking
    // mode so a request line that arrives after accept is not answered with a
    // 404 built from an empty target.
    let _ = stream.set_nonblocking(false);
    let target = {
        let mut reader = BufReader::new(&mut stream);
        let mut line = String::new();
        let _ = reader.read_line(&mut line);
        line.split_whitespace().nth(1).unwrap_or("").to_owned()
    };
    let path = target
        .strip_prefix("http://")
        .or_else(|| target.strip_prefix("https://"))
        .and_then(|rest| rest.find('/').map(|index| &rest[index..]))
        .unwrap_or(&target);
    if path == config.artifact_path && config.chunked_artifact {
        let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(head.as_bytes());
        for chunk in config.artifact.chunks(64) {
            let frame = format!("{:x}\r\n", chunk.len());
            let _ = stream.write_all(frame.as_bytes());
            let _ = stream.write_all(chunk);
            let _ = stream.write_all(b"\r\n");
        }
        let _ = stream.write_all(b"0\r\n\r\n");
        return;
    }
    let (status, body): (&str, &[u8]) = if path == "/desktop/release.json" {
        ("200 OK", config.manifest.as_bytes())
    } else if path == "/desktop/release.json.sig" {
        match &config.signature {
            Some(sig) => ("200 OK", sig.as_bytes()),
            None => ("404 Not Found", b""),
        }
    } else if path == config.artifact_path {
        ("200 OK", &config.artifact)
    } else {
        ("404 Not Found", b"")
    };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

fn manifest(version: &str, target: &str, artifact: &[u8]) -> String {
    manifest_with_size(version, target, artifact, artifact.len())
}

fn manifest_with_size(
    version: &str,
    target: &str,
    artifact: &[u8],
    declared_size: usize,
) -> String {
    let sha256 = format!("{:x}", Sha256::digest(artifact));
    format!(
        r#"{{"schema":1,"version":"{version}","commit":"{}","files":{{"{target}":{{"sha256":"{sha256}","size":{declared_size}}}}}}}"#,
        "a".repeat(40),
    )
}

fn fake_binary(version: &str) -> Vec<u8> {
    format!("#!/bin/sh\necho 'pairfob-desktop {version}'\n").into_bytes()
}

fn executable(path: &Path) -> PathBuf {
    let path = path.to_path_buf();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn directory() -> TempDir {
    TempDir::new().unwrap()
}

#[test]
fn a_newer_manifest_installs_and_reports_the_published_version() {
    let dir = directory();
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, fake_binary("v0.1.0")).unwrap();
        path
    });
    let artifact = fake_binary("v0.2.0");
    let channel = Channel::start("v0.2.0", "darwin-arm64", artifact.clone());

    let updated = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap();

    assert_eq!(updated.version, "v0.2.0");
    assert_eq!(fs::read(&dest).unwrap(), artifact);
    assert!(fs::metadata(&dest).unwrap().permissions().mode() & 0o111 != 0);
    let output = std::process::Command::new(&dest)
        .arg("--version")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains("v0.2.0"));
    let backup = dir.path().join(".pairfob-desktop.update-backup");
    assert_eq!(fs::read(backup).unwrap(), fake_binary("v0.1.0"));
}

#[test]
fn a_hash_mismatch_keeps_the_previous_build() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let artifact = fake_binary("v0.2.0");
    let mut manifest = manifest("v0.2.0", "darwin-arm64", &artifact);
    manifest = manifest.replace(&format!("{:x}", Sha256::digest(&artifact)), &"b".repeat(64));
    let channel = Channel::start_with_manifest(manifest, "darwin-arm64", artifact);

    let error = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();

    assert!(error.contains("SHA-256"), "{error}");
    assert_eq!(fs::read(&dest).unwrap(), old);
}

#[test]
fn a_build_that_does_not_start_is_rolled_back() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let channel = Channel::start("v0.2.0", "darwin-arm64", fake_binary("v9.9.9"));

    let error = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();

    assert!(error.contains("previous build was restored"), "{error}");
    assert_eq!(fs::read(&dest).unwrap(), old);
    assert!(!dir.path().join(".pairfob-desktop.update-backup").exists());
}

#[test]
fn a_build_that_never_answers_version_is_timed_out_and_rolled_back() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let hangs = b"#!/bin/sh\nexec sleep 60\n".to_vec();
    let channel = Channel::start("v0.2.0", "darwin-arm64", hangs);

    let error = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();

    assert!(
        error.contains("did not answer --version in time"),
        "{error}"
    );
    assert!(error.contains("previous build was restored"), "{error}");
    assert_eq!(fs::read(&dest).unwrap(), old);
    assert!(!dir.path().join(".pairfob-desktop.update-backup").exists());
}

#[test]
fn a_manifest_that_is_not_newer_is_refused() {
    let dir = directory();
    let old = fake_binary("v0.3.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let channel = Channel::start("v0.2.0", "darwin-arm64", fake_binary("v0.2.0"));

    let error = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.3.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();

    assert!(error.contains("not newer"), "{error}");
    assert_eq!(fs::read(&dest).unwrap(), old);
}

#[test]
fn missing_public_key_fails_closed() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let channel = Channel::start("v0.2.0", "darwin-arm64", fake_binary("v0.2.0"));

    if update::RELEASE_PUBLIC_KEY_HEX.is_none() {
        let error =
            install_with_current(&channel.base, &dest, "darwin-arm64", "v0.1.0").unwrap_err();
        assert!(error.contains("public key"), "{error}");
        assert_eq!(fs::read(&dest).unwrap(), old);
    }

    let error = fetch_manifest_with_key(&channel.base, None).unwrap_err();
    assert!(error.contains("public key"), "{error}");
    let error = fetch_manifest_with_key(&channel.base, Some("")).unwrap_err();
    assert!(error.contains("public key"), "{error}");
}

#[test]
fn missing_or_invalid_manifest_signature_is_refused() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let artifact = fake_binary("v0.2.0");
    let body = manifest("v0.2.0", "darwin-arm64", &artifact);
    let valid_sig = test_signer::sign_hex_seed(TEST_SEED_HEX, body.as_bytes());

    // Missing signature file (404).
    let unsigned = Channel::start_custom(ChannelConfig {
        manifest: body.clone(),
        signature: None,
        artifact_path: "/desktop/pairfob-desktop-darwin-arm64".into(),
        artifact: artifact.clone(),
        chunked_artifact: false,
    });
    assert!(install_with_key(
        &unsigned.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX
    )
    .is_err());

    // Signature verified with wrong public key.
    let wrong_key = Channel::start("v0.2.0", "darwin-arm64", artifact.clone());
    let error = install_with_key(
        &wrong_key.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        OTHER_PUBLIC_KEY_HEX,
    )
    .unwrap_err();
    assert!(error.contains("signature"), "{error}");

    // Tampered manifest with original signature.
    let tampered = Channel::start_custom(ChannelConfig {
        manifest: body.replace("v0.2.0", "v0.9.9"),
        signature: Some(valid_sig),
        artifact_path: "/desktop/pairfob-desktop-darwin-arm64".into(),
        artifact,
        chunked_artifact: false,
    });
    let error = install_with_key(
        &tampered.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();
    assert!(error.contains("signature"), "{error}");
    assert_eq!(fs::read(&dest).unwrap(), old);
}

#[test]
fn chunked_artifact_exceeding_declared_size_is_capped_and_cleaned_up() {
    let dir = directory();
    let old = fake_binary("v0.1.0");
    let dest = executable(&{
        let path = dir.path().join("pairfob-desktop");
        fs::write(&path, &old).unwrap();
        path
    });
    let declared = fake_binary("v0.2.0");
    let mut oversized = declared.clone();
    oversized.extend(vec![b'#'; 2048]);
    let body = manifest_with_size("v0.2.0", "darwin-arm64", &declared, declared.len());
    let sig = test_signer::sign_hex_seed(TEST_SEED_HEX, body.as_bytes());
    let channel = Channel::start_custom(ChannelConfig {
        manifest: body,
        signature: Some(sig),
        artifact_path: "/desktop/pairfob-desktop-darwin-arm64".into(),
        artifact: oversized,
        chunked_artifact: true,
    });

    let error = install_with_key(
        &channel.base,
        &dest,
        "darwin-arm64",
        "v0.1.0",
        TEST_PUBLIC_KEY_HEX,
    )
    .unwrap_err();

    assert!(
        error.contains("limit") || error.contains("maximum allowed file size"),
        "{error}"
    );
    assert_eq!(fs::read(&dest).unwrap(), old);
    let leftovers: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().contains(".update-"))
        .collect();
    assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
}

#[test]
fn non_loopback_http_and_file_urls_are_rejected_before_curl() {
    let error = fetch_manifest_with_key("http://dl.pairfob.com/desktop", Some(TEST_PUBLIC_KEY_HEX))
        .unwrap_err();
    assert!(error.contains("HTTPS"), "{error}");
    let error =
        fetch_manifest_with_key("file:///tmp/desktop", Some(TEST_PUBLIC_KEY_HEX)).unwrap_err();
    assert!(error.contains("HTTPS"), "{error}");
}

#[test]
fn fetching_a_manifest_rejects_an_unknown_schema() {
    let error = Manifest::parse(
        br#"{"schema":2,"version":"v1.0.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":{"darwin-arm64":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1}}}"#,
    )
    .unwrap_err();
    assert!(error.contains("schema"), "{error}");
}

#[test]
fn manifest_validation_rejects_unknown_targets_and_oversized_files() {
    for manifest in [
        r#"{"schema":1,"version":"v1.0.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":{"windows-amd64":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1}}}"#.to_owned(),
        format!(
            r#"{{"schema":1,"version":"v1.0.0","commit":"{}","files":{{"linux-amd64":{{"sha256":"{}","size":{}}}}}}}"#,
            "a".repeat(40),
            "a".repeat(64),
            MAX_ARTIFACT + 1
        ),
        r#"{"schema":1,"version":"1.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":{"linux-amd64":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1}}}"#.to_owned(),
        r#"{"schema":1,"version":"v1.0.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":{}}"#.to_owned(),
    ] {
        assert!(Manifest::parse(manifest.as_bytes()).is_err(), "{manifest}");
    }
}

#[test]
fn versions_need_three_parts_and_order_numerically() {
    assert_eq!(Version::parse("v1.2.3").unwrap().major, 1);
    assert_eq!(Version::parse(" 1.2.3 ").unwrap().patch, 3);
    assert!(Version::parse("1.2").is_none());
    assert!(Version::parse("1.2.3.4").is_none());
    assert!(Version::parse("v1.x.3").is_none());
    assert!(Version::parse("v1.10.0") > Version::parse("v1.9.0"));
    assert_eq!(Version::parse("v0.2.0").unwrap().to_string(), "0.2.0");
}

#[test]
fn the_update_base_is_https_or_loopback_only() {
    assert!(update::allowed_base("https://dl.pairfob.com/desktop"));
    assert!(update::allowed_base("http://127.0.0.1:8080/desktop"));
    assert!(update::allowed_base("http://localhost:8080/desktop"));
    assert!(update::allowed_base("http://[::1]:8080/desktop"));
    assert!(!update::allowed_base("http://dl.pairfob.com/desktop"));
    assert!(!update::allowed_base("https://user@dl.pairfob.com/desktop"));
    assert!(!update::allowed_base("https://dl.pairfob.com/desktop?x=1"));
    assert!(!update::allowed_base("https://dl.pairfob.com/../desktop"));
    assert!(!update::allowed_base("ftp://dl.pairfob.com/desktop"));
    assert!(!update::allowed_base(""));
}

mod test_signer {
    use base64::Engine as _;
    use sha2::{Digest, Sha512};

    type Gf = [i64; 16];
    const GF0: Gf = [0; 16];
    const GF1: Gf = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const D2: Gf = [
        0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2,
        0x198e, 0xfce7, 0x56df, 0xd9dc, 0x2406,
    ];
    const X: Gf = [
        0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231,
        0xc0a4, 0x53fe, 0xcd6e, 0x36d3, 0x2169,
    ];
    const Y: Gf = [
        0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666,
        0x6666, 0x6666, 0x6666, 0x6666, 0x6666,
    ];
    const L: [u64; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde,
        0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
    ];

    pub fn sign_hex_seed(seed_hex: &str, message: &[u8]) -> String {
        let mut seed = [0u8; 32];
        for i in 0..32 {
            seed[i] = u8::from_str_radix(&seed_hex[i * 2..i * 2 + 2], 16).unwrap();
        }
        let d = Sha512::digest(seed);
        let mut a = [0u8; 32];
        a.copy_from_slice(&d[..32]);
        a[0] &= 248;
        a[31] &= 127;
        a[31] |= 64;
        let pub_bytes = pack(&scalarbase(&a));

        let mut r_hasher = Sha512::new();
        r_hasher.update(&d[32..64]);
        r_hasher.update(message);
        let mut r_digest = [0u8; 64];
        r_digest.copy_from_slice(&r_hasher.finalize());
        let r = reduce(&r_digest);
        let r_bytes = pack(&scalarbase(&r));

        let mut h_hasher = Sha512::new();
        h_hasher.update(r_bytes);
        h_hasher.update(pub_bytes);
        h_hasher.update(message);
        let mut h_digest = [0u8; 64];
        h_digest.copy_from_slice(&h_hasher.finalize());
        let h = reduce(&h_digest);

        let mut x = [0i64; 64];
        for i in 0..32 {
            x[i] = i64::from(r[i]);
        }
        for i in 0..32 {
            for j in 0..32 {
                x[i + j] += i64::from(h[i]) * i64::from(a[j]);
            }
        }
        let s_bytes = mod_l(&mut x);
        let mut sig = [0u8; 64];
        sig[..32].copy_from_slice(&r_bytes);
        sig[32..64].copy_from_slice(&s_bytes);
        format!(
            "{}\n",
            base64::engine::general_purpose::STANDARD.encode(sig)
        )
    }

    fn car(o: &mut Gf) {
        for i in 0..16 {
            o[i] += 1 << 16;
            let c = o[i] >> 16;
            o[(i + 1) * usize::from(i < 15)] += c - 1 + 37 * (c - 1) * i64::from(i == 15);
            o[i] -= c << 16;
        }
    }
    fn sel(p: &mut Gf, q: &mut Gf, b: i64) {
        let c = !(b - 1);
        for i in 0..16 {
            let t = c & (p[i] ^ q[i]);
            p[i] ^= t;
            q[i] ^= t;
        }
    }
    fn add_gf(a: Gf, b: Gf) -> Gf {
        let mut o = GF0;
        for i in 0..16 {
            o[i] = a[i] + b[i];
        }
        o
    }
    fn sub_gf(a: Gf, b: Gf) -> Gf {
        let mut o = GF0;
        for i in 0..16 {
            o[i] = a[i] - b[i];
        }
        o
    }
    fn mul(a: Gf, b: Gf) -> Gf {
        let mut t = [0i64; 31];
        for i in 0..16 {
            for j in 0..16 {
                t[i + j] += a[i] * b[j];
            }
        }
        for i in 0..15 {
            t[i] += 38 * t[i + 16];
        }
        let mut o = GF0;
        o.copy_from_slice(&t[..16]);
        car(&mut o);
        car(&mut o);
        o
    }
    fn inv(i_val: Gf) -> Gf {
        let mut c = i_val;
        for a in (0..=253).rev() {
            c = mul(c, c);
            if a != 2 && a != 4 {
                c = mul(c, i_val);
            }
        }
        c
    }
    fn pack_gf(n: Gf) -> [u8; 32] {
        let mut t = n;
        car(&mut t);
        car(&mut t);
        car(&mut t);
        let mut m = GF0;
        for _ in 0..2 {
            m[0] = t[0] - 0xffed;
            for i in 1..15 {
                m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
                m[i - 1] &= 0xffff;
            }
            m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
            let b = (m[15] >> 16) & 1;
            m[14] &= 0xffff;
            sel(&mut t, &mut m, 1 - b);
        }
        let mut o = [0u8; 32];
        for i in 0..16 {
            o[2 * i] = (t[i] & 0xff) as u8;
            o[2 * i + 1] = (t[i] >> 8) as u8;
        }
        o
    }
    fn add_pt(p: &mut [Gf; 4], q: &[Gf; 4]) {
        let a = mul(sub_gf(p[1], p[0]), sub_gf(q[1], q[0]));
        let b = mul(add_gf(p[1], p[0]), add_gf(q[1], q[0]));
        let c = mul(mul(p[3], q[3]), D2);
        let d = mul(add_gf(p[2], p[2]), q[2]);
        let e = sub_gf(b, a);
        let f = sub_gf(d, c);
        let g = add_gf(d, c);
        let h = add_gf(b, a);
        p[0] = mul(e, f);
        p[1] = mul(h, g);
        p[2] = mul(g, f);
        p[3] = mul(e, h);
    }
    fn scalarbase(s: &[u8; 32]) -> [Gf; 4] {
        let mut q = [X, Y, GF1, mul(X, Y)];
        let mut p = [GF0, GF1, GF1, GF0];
        for i in (0..=255).rev() {
            let b = (s[i >> 3] >> (i & 7)) & 1;
            for k in 0..4 {
                sel(&mut p[k], &mut q[k], i64::from(b));
            }
            add_pt(&mut q, &p);
            let p_copy = p;
            add_pt(&mut p, &p_copy);
            for k in 0..4 {
                sel(&mut p[k], &mut q[k], i64::from(b));
            }
        }
        p
    }
    fn pack(p: &[Gf; 4]) -> [u8; 32] {
        let zi = inv(p[2]);
        let tx = mul(p[0], zi);
        let ty = mul(p[1], zi);
        let mut r = pack_gf(ty);
        r[31] ^= (pack_gf(tx)[0] & 1) << 7;
        r
    }
    fn mod_l(x: &mut [i64; 64]) -> [u8; 32] {
        for i in (32..=63).rev() {
            let mut carry = 0i64;
            for j in (i - 32)..(i - 12) {
                x[j] += carry - 16 * x[i] * (L[j - (i - 32)] as i64);
                carry = (x[j] + 128) >> 8;
                x[j] -= carry << 8;
            }
            x[i - 12] += carry;
            x[i] = 0;
        }
        let mut carry = 0i64;
        for j in 0..32 {
            x[j] += carry - (x[31] >> 4) * (L[j] as i64);
            carry = x[j] >> 8;
            x[j] &= 255;
        }
        for j in 0..32 {
            x[j] -= carry * (L[j] as i64);
        }
        let mut r = [0u8; 32];
        for i in 0..32 {
            x[i + 1] += x[i] >> 8;
            r[i] = (x[i] & 255) as u8;
        }
        r
    }
    fn reduce(digest: &[u8; 64]) -> [u8; 32] {
        let mut x = [0i64; 64];
        for i in 0..64 {
            x[i] = i64::from(digest[i]);
        }
        mod_l(&mut x)
    }
}
