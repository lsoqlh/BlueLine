# Blue Line · v0.1.0 Public Beta

[中文入口](../README.md) · [English guide](../README.en.md) · [Release notes](../CHANGELOG.md)

## What to share

For a first look, share the repository and the local demo. A visitor can start with Node.js 26, `npm ci` and `npm run demo`. The address printed in the terminal is local to that computer. The fictional port story includes an initial tally of 116 voyages and a correction to 106 after duplicate entries were removed. Use this example to check whether a reader can find the original claim, the reason it changed and the later review.

The demo uses the real reader with local fixtures, in-memory settings and an isolated read-only service. It omits administrative tools, sign-in, feedback submission and analytics. It does not demonstrate the accuracy of live ingestion, the reliability of a provider or forecast performance.

## Release checklist

- [ ] Choose the exact commit with a successful [CI run](https://github.com/lsoqlh/BlueLine/actions/workflows/ci.yml). The full job covers both product builds and Chrome reader journeys.
- [ ] Open the linked screenshots and confirm only synthetic events appear. To regenerate them, run the CI workflow manually and download `blueline-previews`. Locally, install Chrome, ffmpeg and Chinese fonts, then run `npm run previews`.
- [ ] For a code-only release, omit live-site claims. For a public deployment, complete the operator checks below on the deployment being shared.
- [ ] Confirm that sharing the repository history is acceptable. Two historical captured fixtures were replaced on the current branch. Earlier commits remain accessible.
- [ ] When ready to announce, create the tag `v0.1.0` at the tested commit. Use the title **v0.1.0 Public Beta**, mark it as a **pre-release** and use the [changelog](../CHANGELOG.md) for the announcement. Change the unreleased heading only upon publication.

## Operator checks for a hosted site

| Area | How to verify |
|---|---|
| Configuration | Use `server/.env.local.example` as a template for `server/.env`. Replace any legacy sample admin token. Keep development mode disabled. Bind the API to loopback behind your own reverse proxy. |
| Modes | The default mode is `macro`. For the extended edition pair `BLUE_LINE_PRODUCT_MODE=full` on the server with `VITE_PRODUCT_MODE=full` at build time. Rebuild and restart both sides together. |
| Identity | Set `BLUE_LINE_SITE_URL` to the actual public HTTPS origin. Check `BLUE_LINE_SITE_HOST` and the operator’s upstream contact. Build-only `BL_SITE_ORIGIN` takes precedence for canonical, feed and sitemap links. Keep the two origins aligned. |
| Contact | Set optional `VITE_CONTACT_EMAIL` in the project root `.env.local` before building. This value is public. Verify feedback, removal and privacy requests reach the operator. Test the analytics opt-out on a fresh browser. |
| Email | Account mail requires a valid site address, `RESEND_API_KEY` and `BLUE_LINE_MAIL_FROM`. Use a controlled test address to verify sign-in links, delivery and expiration before advertising the feature. |
| Database | Follow the [upgrade guide](upgrade-2026-12.md). Test against a disposable copy, verify backups and restoration, and compare event counts, corrections and review outcomes. Keep databases and runtime records outside the public tree. |
| Background jobs | Follow the [worker rollout](07-deploy.md) on a disposable copy first. Enable `BLUE_LINE_JOBS=1` on both processes together. Confirm one scheduler, a healthy worker, authenticated status lookup and a saved result after closing the browser. Verify the provider prices and daily caps. Keep the previous configuration until these checks pass. |
| Ingestion | Review source terms, sample original articles and corrections and check timestamps. Confirm the worker is healthy. A fresh response timestamp alone does not establish fresh coverage. |
| Rendering | With a populated local database, running local API and Chrome, run `npm run prerender` then `node scripts/check-prerender-wiring.mjs --require-artifacts`. Check the share image, canonical URLs and RSS in the rendered output. |
| Operations | Measure response time, failures, worker backlog and memory on the intended host. Check the restore procedure and outbound provider behavior under realistic load. |

## What the measurements mean

`npm run benchmark` exercises the production overview function on two in-memory SQLite fixtures with 360 and 10,000 linked events. Each case warms once, then performs 20 uncached measurements including serialization and gzip. CI enforces a maximum of four prepared reads, stable output for a fixed clock and the expected page size. Median and 95th-percentile times depend on hardware. Network latency, production storage, ingestion and concurrent writers are outside this test.

The topic overview counts visible events attached to a topic. One event can belong to several topics. The newest collection timestamp uses eligible events across the overview. A cached page separately reports its snapshot time. Historical source coverage is documented with a [measurement date](04-provenance.md).

Review history uses a bounded response with at most 20 entries per topic. Overdue records can occupy some of those slots. A review can lack a matching public evidence link. The interface distinguishes the original forecast basis, the verification method and linked evidence when available. Missing links and unverifiable outcomes should be considered when interpreting any individual prediction.

## API transition

The [architecture guide](01-architecture.md) documents refresh receipts, job recovery and the compatibility period. The existing synchronous and streaming refresh paths, snapshot reads and legacy merge remain available. No endpoint is scheduled for removal in this beta. Keep older clients supported for at least one announced release cycle and verify the bundled tools before scheduling removal.

## Code maintenance in this beta

- One browser-safe module now implements numerical matching, meaningful token checks and title similarity for both the reader and the ingestion pipeline. Comparison tests covered decimal amounts, punctuation, date windows and unrelated titles.
- The two story layouts reuse the same editing and timeline controls. Story and event pages share a header. Forecast history and pending records share evidence and filtering components.
- The collectors reuse RSS, daily-price and quote parsing while keeping provider-specific rules. The CI runner keeps an explicit list of tests and rejects new unlisted checks without a documented exemption.

## Maintenance priorities after beta

1. Add paginated review history so older decisions remain accessible without increasing first-load size. Test that pagination never skips or repeats a decision when newer reviews arrive.
2. Track source coverage over time by provider, including unavailable articles, quotations and corrections. Publish the denominator and date with each measurement.
3. Profile real high-volume topics before adding new indexes or caches. Preserve the four-read overview budget and measure reader latency under concurrent ingestion.
4. Keep collector differences explicit, especially provider-specific dates and error handling. Share parsing and ranking only when comparison tests demonstrate equivalent behavior in both modes. Keep UI components independent of end-to-end orchestration.
