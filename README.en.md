# Blue Line

**What happened next?** Follow a financial news story over time, check the sources behind an event and see how earlier forecasts held up.

[中文](README.md) · English · [Beta notes](CHANGELOG.md) · [Operator checklist](docs/public-beta.md)

[![CI](https://github.com/lsoqlh/BlueLine/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lsoqlh/BlueLine/actions/workflows/ci.yml)
![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-2E4A6E)
[![Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-7A5E1C)](LICENSE)

![A fictional shipping story from the overview to the timeline and a corrected event](docs/assets/demo.gif)

## Try it locally

With Node.js 26 or later installed, run the following commands.

```bash
git clone https://github.com/lsoqlh/BlueLine.git
cd BlueLine
npm ci
npm run demo
```

Open the loopback address printed in the terminal. Once dependencies are installed, the demo works offline. It builds the Chinese-language reader with 12 fictional topics, 360 events, 12 pending forecasts and 24 completed reviews. It requires no database, account or API keys. Press Ctrl+C to stop.

1. Compare the latest event (最新动态) with the latest major event (最近重大事件) on the first topic.
2. Open that topic. Select a period on the timeline with a pointer or use the arrow keys and Enter. Look for the correction marker.
3. Use the demo banner to open the corrected event. Read the local article and compare its quotation with the correction.
4. Open forecast records (预测记录). Expand a reviewed forecast to compare the information available at the time with the subsequent decision.

[Overview](docs/assets/screenshot-home.png) · [Timeline](docs/assets/screenshot-story.png) · [Mobile](docs/assets/screenshot-mobile.png) · [Correction](docs/assets/screenshot-event.png)

## How it works

```mermaid
flowchart TD
  A["News sources"] --> B["Collection and filtering"]
  B --> C["Events in SQLite"]
  C --> D["Topics and timelines"]
  C --> E["Sources and corrections"]
  C --> F["Forecasts and reviews"]
  D --> G["Read API"]
  E --> G
  F --> G
  G --> H["React reader"]
```

Several topics can share an event. The data model links the event to articles, quotations, corrections and any later reviews. The overview separates the most recent visible recording time from the date of an event. The demo uses the reader with an in-memory data service.

The pipeline combines rules and optional language models. Summaries can be wrong. Some events have only a source name, and some links require a subscription or have expired. Published coverage figures are dated snapshots. Forecasts are research records. The history view returns a bounded set per topic. See the [limitations and roadmap](docs/public-beta.md).

[Architecture](docs/01-architecture.md) · [Data model](docs/02-data-model.md) · [Pipeline](docs/03-pipeline.md) · [Provenance](docs/04-provenance.md) · [Forecast ledger](docs/06-ledger.md)

## Development

Read the [upgrade and recovery procedure](docs/upgrade-2026-12.md) before starting against an existing database. After `npm ci`, start the local API.

```bash
cp -n server/.env.local.example server/.env
npm run server
```

Run `npm run dev` in another terminal and open [127.0.0.1:3000](http://127.0.0.1:3000). The API listens on port 8787 by default. A fresh database starts empty. Live ingestion depends on the configured sources and processing services. Model-dependent steps are skipped when keys are absent. Leave administrative writes disabled unless needed.

| Command | What it checks |
|---|---|
| `npm run test:demo` | Fixtures, application routes, source links and isolation |
| `npm run test:demo -- --browser` | Phone and desktop reader journeys using Chrome |
| `npm run benchmark` | Uncached overview query count, latency and payload sizes |
| `npm run build` | TypeScript and the production frontend bundle |
| `npm run ci` | Regressions, both product builds, browser checks and offline contracts. Also requires SQLite CLI, rsync and Chrome. |

## Contribute

This project is maintained independently. [Issues](https://github.com/lsoqlh/BlueLine/issues/new/choose) and [pull requests](CONTRIBUTING.md) are welcome in English or Chinese. Use [private reporting](SECURITY.md) for sensitive matters.

The code is licensed under [Apache 2.0](LICENSE). Third-party news content, databases and provider data have separate terms. The demo and the two replaced regression fixtures use synthetic data. Earlier Git history remains intact.
