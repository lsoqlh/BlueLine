# Changelog

## v0.1.0 Public Beta · Unreleased

### Reader experience

- The topic overview now distinguishes the newest event, the latest major development and the time data was recorded. Empty categories keep their filters and offer a direct reset.
- Select a period on a story timeline to examine events, corrections, available sources and forecast deadlines. Keyboard users can move between periods and clear the selection.
- Forecasts separate the evidence available when a prediction was made from the later review. Open the record to see its outcome, verification method and supporting events when available.
- The privacy and methodology pages describe optional account and email features, feedback, analytics and source limitations.
- New forecasts cover news topics. The full edition retains company analysis and historical records. The reader distinguishes an unavailable topic from a temporary loading failure.

### For developers and operators

- A saved refresh returns committed event IDs. Eligible topics can receive a server-initiated forecast after the browser closes. Automatic forecasts reserve budget and share one retry across generation and review.
- The [separate job worker](docs/07-deploy.md) is opt-in. Existing API clients have a [documented transition](docs/01-architecture.md). Updates use revision checks to protect concurrent edits.

- Run `npm ci` and `npm run demo` to explore 12 fictional topics, 360 events and 36 forecasts without a news database, mail account or provider keys.
- Replaced two captured regression fixtures with synthetic data in the current tree. Earlier commits are unchanged.
- The overview fetches summaries in one batch for the visible page. `npm run benchmark` measures uncached latency and response sizes on two repeatable datasets.
- Shared headline matching, source parsers and reader components replace duplicate code.
- Forecast rechecks retain evidence references. Calendar reminders alone cannot establish that an event occurred.
- Set a real `BLUE_LINE_SITE_URL` before sending mail or prerendering. The [operator checklist](docs/public-beta.md) covers setup and upgrade checks.

### Known limits

The reader interface is primarily Chinese. Source availability and source quality vary. The history view uses a bounded per-topic response. Unverified forecasts are research records and offer no investment advice. The demo does not test external providers or production operations.
