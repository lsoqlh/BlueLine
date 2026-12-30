# Contributing to Blue Line

A useful change shows what a reader can now do and how to verify it. Issues and pull requests are welcome in English or Chinese.

## Run locally

Use Node.js 26 and the committed lockfile. `npm ci` followed by `npm run demo` opens a synthetic, read-only edition at the printed loopback URL. It does not need an account or provider key. The full development setup is in the [English guide](README.en.md) and [中文说明](README.md).

## Before a pull request

- Keep one change per pull request. Document the visible impact and link the issue when one exists.
- Use fictional fixtures with local articles. Keep database files, cookies, provider responses, reader credentials and access logs out of the repository. Report sensitive problems [privately](SECURITY.md).
- Add a regression that exercises the behavior. Include missing evidence, empty results and keyboard or touch interaction when relevant. Keep an event’s publication date, collection time, forecast deadline and verification time distinct.
- Run `npm run lint`, `npm run typecheck` and `npm run test:demo`. The complete `npm run ci` suite also needs SQLite CLI, rsync and Chrome or Chromium. Set `CHROME_PATH` if needed. Run both product modes when changing visibility, grading or data projections.
- For visual changes, include a phone and desktop screenshot from the synthetic demo. Regenerate the README previews with `npm run previews` when needed. This also requires ffmpeg and Chinese fonts. A manual CI run provides a downloadable preview archive.
- For schema changes, test both a clean database and an upgrade from a disposable copy. Include a rollback procedure and record any data conversion in the [upgrade guide](docs/upgrade-2026-12.md).

Contributions are made under the repository’s [Apache 2.0 license](LICENSE).
