//! Minimal RFC 8032 Ed25519 signature verification for release manifests.
//! Uses `sha2::Sha512` and pure-integer Curve25519 field arithmetic so the
//! updater stays dependency-light and works in offline builds.

use base64::Engine as _;
use sha2::{Digest, Sha512};

const PUBLIC_KEY_BYTES: usize = 32;
const SIGNATURE_BYTES: usize = 64;

type Gf = [i64; 16];

const GF0: Gf = [0; 16];
const GF1: Gf = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const D: Gf = [
    0x78a3, 0x1359, 0x4dca, 0x75eb, 0xd8ab, 0x4141, 0x0a4d, 0x0070, 0xe898, 0x7779, 0x4079, 0x8cc7,
    0xfe73, 0x2b6f, 0x6cee, 0x5203,
];
const D2: Gf = [
    0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2, 0x198e,
    0xfce7, 0x56df, 0xd9dc, 0x2406,
];
const X: Gf = [
    0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231, 0xc0a4,
    0x53fe, 0xcd6e, 0x36d3, 0x2169,
];
const Y: Gf = [
    0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666,
    0x6666, 0x6666, 0x6666, 0x6666,
];
const I: Gf = [
    0xa0b0, 0x4a0e, 0x1b27, 0xc4ee, 0xe478, 0xad2f, 0x1806, 0x2f43, 0xd7a7, 0x3dfb, 0x0099, 0x2b4d,
    0xdf0b, 0x4fc1, 0x2480, 0x2b83,
];

const L_BYTES: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];

const L_LIMBS: [u64; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];

/// Verifies a base64-encoded Ed25519 signature over `manifest` using a
/// hex-encoded 32-byte public key. Fails closed when the key is missing or
/// malformed, the signature is malformed, or verification fails.
pub fn verify_manifest_signature(
    public_key_hex: Option<&str>,
    manifest: &[u8],
    signature: &[u8],
) -> Result<(), String> {
    let key = decode_public_key(public_key_hex)?;
    let sig_text = std::str::from_utf8(signature)
        .map_err(|_| "release signature is not a base64 Ed25519 signature".to_owned())?;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(sig_text.trim())
        .map_err(|_| "release signature is not a base64 Ed25519 signature".to_owned())?;
    let sig: [u8; SIGNATURE_BYTES] = sig_bytes
        .try_into()
        .map_err(|_| "release signature is not a base64 Ed25519 signature".to_owned())?;
    if !verify_raw(&key, manifest, &sig) {
        return Err("release manifest signature does not match".into());
    }
    Ok(())
}

/// Validates and decodes the embedded 32-byte hex Ed25519 public key.
pub fn decode_public_key(public_key_hex: Option<&str>) -> Result<[u8; PUBLIC_KEY_BYTES], String> {
    let value = public_key_hex.map(str::trim).unwrap_or("");
    if value.is_empty() {
        return Err(
            "release public key is not embedded in this build; rebuild with PAIRFOB_RELEASE_PUBLIC_KEY_HEX=<hex>"
                .into(),
        );
    }
    if value.len() != PUBLIC_KEY_BYTES * 2 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("release public key must be 32 hex-encoded bytes".into());
    }
    let mut key = [0u8; PUBLIC_KEY_BYTES];
    for (index, slot) in key.iter_mut().enumerate() {
        let pair = &value[index * 2..index * 2 + 2];
        *slot = u8::from_str_radix(pair, 16)
            .map_err(|_| "release public key must be 32 hex-encoded bytes".to_owned())?;
    }
    Ok(key)
}

pub fn verify_raw(
    public_key: &[u8; PUBLIC_KEY_BYTES],
    message: &[u8],
    signature: &[u8; SIGNATURE_BYTES],
) -> bool {
    let r_bytes: &[u8; 32] = match signature[0..32].try_into() {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    let s_bytes: &[u8; 32] = match signature[32..64].try_into() {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    if !scalar_is_canonical(s_bytes) {
        return false;
    }

    let Some(mut p) = unpack_neg(public_key) else {
        return false;
    };
    if unpack_neg(r_bytes).is_none() {
        return false;
    }

    let mut hasher = Sha512::new();
    hasher.update(r_bytes);
    hasher.update(public_key);
    hasher.update(message);
    let mut digest = [0u8; 64];
    digest.copy_from_slice(&hasher.finalize());
    let h = reduce_mod_l(&digest);

    let q = scalarmult(&mut p, &h);
    let mut b = [GF0, GF0, GF1, GF0];
    b[0] = X;
    b[1] = Y;
    b[3] = mul(X, Y);
    let mut r_check = scalarmult(&mut b, s_bytes);
    add(&mut r_check, &q);
    let packed = pack(&r_check);
    ct_eq(&packed, r_bytes)
}

fn scalar_is_canonical(s: &[u8; 32]) -> bool {
    for i in (0..32).rev() {
        if s[i] < L_BYTES[i] {
            return true;
        }
        if s[i] > L_BYTES[i] {
            return false;
        }
    }
    false
}

fn y_is_canonical(encoded: &[u8; 32]) -> bool {
    // Field prime p = 2^255 - 19: in little-endian with bit 255 masked off,
    // all bytes 1..30 are 0xff and byte 31 is 0x7f only when byte 0 < 0xed.
    let top = encoded[31] & 0x7f;
    if top < 0x7f {
        return true;
    }
    if encoded[1..31].iter().all(|&b| b == 0xff) {
        return encoded[0] < 0xed;
    }
    true
}

fn ct_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn car25519(o: &mut Gf) {
    for i in 0..16 {
        o[i] += 1 << 16;
        let c = o[i] >> 16;
        o[(i + 1) * usize::from(i < 15)] += c - 1 + 37 * (c - 1) * i64::from(i == 15);
        o[i] -= c << 16;
    }
}

fn sel25519(p: &mut Gf, q: &mut Gf, b: i64) {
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
    car25519(&mut o);
    car25519(&mut o);
    o
}

fn sq(a: Gf) -> Gf {
    mul(a, a)
}

fn inv25519(i_val: Gf) -> Gf {
    let mut c = i_val;
    for a in (0..=253).rev() {
        c = sq(c);
        if a != 2 && a != 4 {
            c = mul(c, i_val);
        }
    }
    c
}

fn pow2523(i_val: Gf) -> Gf {
    let mut c = i_val;
    for a in (0..=250).rev() {
        c = sq(c);
        if a != 1 {
            c = mul(c, i_val);
        }
    }
    c
}

fn unpack25519(n: &[u8; 32]) -> Gf {
    let mut o = GF0;
    for i in 0..16 {
        o[i] = i64::from(n[2 * i]) + (i64::from(n[2 * i + 1]) << 8);
    }
    o[15] &= 0x7fff;
    o
}

fn pack25519(n: Gf) -> [u8; 32] {
    let mut t = n;
    car25519(&mut t);
    car25519(&mut t);
    car25519(&mut t);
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
        sel25519(&mut t, &mut m, 1 - b);
    }
    let mut o = [0u8; 32];
    for i in 0..16 {
        o[2 * i] = (t[i] & 0xff) as u8;
        o[2 * i + 1] = (t[i] >> 8) as u8;
    }
    o
}

fn par25519(a: Gf) -> u8 {
    pack25519(a)[0] & 1
}

fn neq25519(a: Gf, b: Gf) -> bool {
    !ct_eq(&pack25519(a), &pack25519(b))
}

fn unpack_neg(p: &[u8; 32]) -> Option<[Gf; 4]> {
    if !y_is_canonical(p) {
        return None;
    }
    let y = unpack25519(p);
    let mut num = sq(y);
    let den = add_gf(mul(num, D), GF1);
    num = sub_gf(num, GF1);

    let v3 = mul(sq(den), den);
    let v7 = mul(sq(v3), den);
    let mut x = mul(pow2523(mul(num, v7)), mul(num, v3));

    let mut check = mul(sq(x), den);
    if neq25519(check, num) {
        x = mul(x, I);
    }
    check = mul(sq(x), den);
    if neq25519(check, num) {
        return None;
    }
    let sign = p[31] >> 7;
    if pack25519(x) == [0u8; 32] && sign == 1 {
        return None;
    }
    if par25519(x) == sign {
        x = sub_gf(GF0, x);
    }
    Some([x, y, GF1, mul(x, y)])
}

fn cswap(p: &mut [Gf; 4], q: &mut [Gf; 4], b: u8) {
    for i in 0..4 {
        sel25519(&mut p[i], &mut q[i], i64::from(b));
    }
}

fn add(p: &mut [Gf; 4], q: &[Gf; 4]) {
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

fn scalarmult(q: &mut [Gf; 4], s: &[u8; 32]) -> [Gf; 4] {
    let mut p = [GF0, GF1, GF1, GF0];
    for i in (0..=255).rev() {
        let b = (s[i >> 3] >> (i & 7)) & 1;
        cswap(&mut p, q, b);
        add(q, &p);
        let p_copy = p;
        add(&mut p, &p_copy);
        cswap(&mut p, q, b);
    }
    p
}

fn pack(p: &[Gf; 4]) -> [u8; 32] {
    let zi = inv25519(p[2]);
    let tx = mul(p[0], zi);
    let ty = mul(p[1], zi);
    let mut r = pack25519(ty);
    r[31] ^= par25519(tx) << 7;
    r
}

fn reduce_mod_l(digest: &[u8; 64]) -> [u8; 32] {
    let mut x = [0i64; 64];
    for i in 0..64 {
        x[i] = i64::from(digest[i]);
    }
    for i in (32..=63).rev() {
        let mut carry = 0i64;
        for j in (i - 32)..(i - 12) {
            x[j] += carry - 16 * x[i] * (L_LIMBS[j - (i - 32)] as i64);
            carry = (x[j] + 128) >> 8;
            x[j] -= carry << 8;
        }
        x[i - 12] += carry;
        x[i] = 0;
    }
    let mut carry = 0i64;
    for j in 0..32 {
        x[j] += carry - (x[31] >> 4) * (L_LIMBS[j] as i64);
        carry = x[j] >> 8;
        x[j] &= 255;
    }
    for j in 0..32 {
        x[j] -= carry * (L_LIMBS[j] as i64);
    }
    let mut r = [0u8; 32];
    for i in 0..32 {
        x[i + 1] += x[i] >> 8;
        r[i] = (x[i] & 255) as u8;
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_bytes<const N: usize>(text: &str) -> [u8; N] {
        assert_eq!(text.len(), N * 2);
        let mut out = [0u8; N];
        for i in 0..N {
            out[i] = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).unwrap();
        }
        out
    }

    #[test]
    fn rfc8032_test_vectors() {
        // RFC 8032 §7.1 TEST 1 (empty message)
        let pk1 =
            hex_bytes::<32>("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        let sig1 = hex_bytes::<64>(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
             5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        );
        assert!(verify_raw(&pk1, b"", &sig1));

        // RFC 8032 §7.1 TEST 2 (1-byte message 0x72)
        let pk2 =
            hex_bytes::<32>("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
        let sig2 = hex_bytes::<64>(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da\
             085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        );
        assert!(verify_raw(&pk2, &[0x72], &sig2));

        // RFC 8032 §7.1 TEST 3 (2-byte message 0xaf82)
        let pk3 =
            hex_bytes::<32>("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025");
        let sig3 = hex_bytes::<64>(
            "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac\
             18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
        );
        assert!(verify_raw(&pk3, &[0xaf, 0x82], &sig3));

        // Mutating message, key, or signature must fail.
        assert!(!verify_raw(&pk3, &[0xaf, 0x83], &sig3));
        let mut bad_sig = sig3;
        bad_sig[0] ^= 1;
        assert!(!verify_raw(&pk3, &[0xaf, 0x82], &bad_sig));
        assert!(!verify_raw(&pk1, &[0xaf, 0x82], &sig3));
    }

    #[test]
    fn rejects_non_canonical_s_and_missing_or_bad_keys() {
        let pk =
            hex_bytes::<32>("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        let mut sig = hex_bytes::<64>(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
             5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        );
        // Set S = L (non-canonical).
        sig[32..64].copy_from_slice(&L_BYTES);
        assert!(!verify_raw(&pk, b"", &sig));

        assert!(verify_manifest_signature(None, b"{}", b"sig").is_err());
        assert!(verify_manifest_signature(Some("  "), b"{}", b"sig").is_err());
        assert!(verify_manifest_signature(Some("abcd"), b"{}", b"sig").is_err());
        assert!(verify_manifest_signature(Some(&"a".repeat(64)), b"{}", b"not-base64").is_err());
    }

    #[test]
    fn matches_go_crypto_ed25519_manifest_signature_and_rejects_bad_points() {
        let pub_hex = "9d841b5e6ece3e82895e235fa6ca7d5391d03bd81b527607141472a82b646784";
        let manifest = br#"{"schema":1,"version":"v0.2.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":{"darwin-arm64":{"sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","size":12}}}"#;
        let sig = b"WjiT8DfKnQyFp+pXppkJ5L+5KRikbb6FLJazbTuGAE0pRUOryaL9JLGtc451ay6yiWvj1lPOa1ub0uZjwpy2Bg==\n";
        verify_manifest_signature(Some(pub_hex), manifest, sig).unwrap();

        let mut tampered = manifest.to_vec();
        tampered[12] = b'2';
        assert!(verify_manifest_signature(Some(pub_hex), &tampered, sig).is_err());

        // Non-canonical y = p (2^255 - 19).
        let non_canonical_y = [
            0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ];
        assert!(unpack_neg(&non_canonical_y).is_none());

        // x == 0 with negative sign bit (0x80 in byte 31, y == 1).
        let mut neg_zero = [0u8; 32];
        neg_zero[0] = 1;
        neg_zero[31] = 0x80;
        assert!(unpack_neg(&neg_zero).is_none());
    }
}
