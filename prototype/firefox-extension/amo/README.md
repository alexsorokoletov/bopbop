# AMO submission pack: bopbop for Firefox 0.1.0 (listed)

Status: ready for review. NOT submitted.

## Files

| File                                           | What                                                                                                                                                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metadata.json`                                | `web-ext sign --amo-metadata`: name, summary (227 chars), description (Markdown), categories `web-development` + `tabs`, homepage, developer comments (preview note), `is_experimental: true`, version license `MIT`, release notes, review notes |
| `privacy-policy.md`                            | Privacy policy text. The add-on create API does not take it: paste it in the Developer Hub (Edit Product Page > Privacy Policy) after the upload                                                                                                    |
| `screenshots/*.png`                            | 4 screenshots, 1280x800, with `captions.json`. Upload in the Developer Hub (web-ext cannot)                                                                                                                                                         |
| `../artifacts/bopbop-firefox-0.1.0.zip`        | The package (`node firefox-extension/scripts/build.mjs --zip`)                                                                                                                                                                                      |
| `../artifacts/bopbop-firefox-0.1.0-source.zip` | Source archive + `SOURCE-README.md`. Not required (nothing is minified or bundled); upload only if Mozilla asks                                                                                                                                    |

Set by hand in the Developer Hub after the upload (the API does not take them):

- Support site: `https://github.com/alexsorokoletov/bopbop/issues`
- Privacy policy: `privacy-policy.md`
- Screenshots + captions

## Before you submit

1. Publish the bopbop server with Firefox support (`BBM_BROWSER=firefox`) to npm. The listing and the review notes say
   `npx bopbop` / `bopbop@0.6.0`: today npm `bopbop` 0.5.0 has no Firefox mode, so nobody can pair the add-on.
   If the version is not 0.6.0, change it in `metadata.json` (`version.approval_notes`).
2. Make sure the public source link in the description (`github.com/alexsorokoletov/bopbop`) has the Firefox code, or
   change the link.

## Sign and submit (listed)

```sh
cd prototype
node firefox-extension/scripts/build.mjs --zip
cd firefox-extension
# AMO API key: issuer (JWT key) and secret, from your secret store; never commit them
WEB_EXT_API_KEY="$AMO_JWT_ISSUER" \
WEB_EXT_API_SECRET="$AMO_JWT_SECRET" \
npx -y web-ext@10.9.0 sign \
  --channel=listed \
  --source-dir dist \
  --artifacts-dir artifacts \
  --amo-metadata amo/metadata.json \
  --approval-timeout 0
```

`--approval-timeout 0`: return after the upload; do not wait for the review.

## Evidence

- `web-ext lint` (10.9.0) on the package: 0 errors, 0 notices, 1 warning `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`
  (the manifest has no `gecko_android` key: the add-on is desktop only, tab groups do not exist on Android).
- Smoke test: `node firefox-extension/scripts/smoke.mjs [--headed]` (11 checks, throwaway profile).
