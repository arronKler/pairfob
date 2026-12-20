# Security

Report vulnerabilities privately through GitHub Security Advisories:

https://github.com/arronKler/pairfob/security/advisories/new

Do not open a public issue for a security report.

## Secrets that never belong in git

`OPERATOR_TOKEN` and `IP_HASH_PEPPER` for pairfob.com live in the Cloudflare
dashboard, not this repository. Local files that stay gitignored:

- `workers/pairfob-origin/.dev.vars`
- `workers/pairfob-origin/.prod-operator-token`
- `.dev/` (pairing state, reconnect tokens, local TLS keys)
- `log/`

A clone cannot enroll into production without those dashboard secrets and a
Cloudflare login on the pairfob.com account. Keep account 2FA on. Do not put
wrangler API tokens in the repo or in plaintext CI.

## Release and app signing keys

All release and app signing credentials stay off the repository:

- **Daemon Ed25519 release signing key**: `~/.config/pairfob/release-signing.key`
  (or `PAIRFOB_RELEASE_KEY`), used by `scripts/publish-daemon.sh` and
  `cmd/releasekey` to sign `daemon/release.json.sig`. Back up offline; never
  commit the private key.
- **macOS `Pairfob Daemon Signing` keychain private key**: the self-signed code
  signing certificate (SHA-1 pinned in `scripts/macos-signing.sh`) and its
  private key live only in the release Mac's keychain so TCC privacy grants
  survive daemon updates.
- **Android beta signing key**: `mobile/android/keystore.properties` and
  `mobile/android/app/pairfob-beta.keystore` stay gitignored on the release
  machine.
- **iOS App Store Connect API `.p8` key**: the `.p8` private key (`ASC_KEY`),
  key ID, issuer ID, and Apple signing identities used for TestFlight and App
  Store uploads live only on the release machine and never enter git.

If you suspect any signing key was exposed, use the private advisory link above;
do not open a public issue.
