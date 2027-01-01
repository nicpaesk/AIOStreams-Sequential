# Test Search next group and Show more

Use an isolated development machine with Node 24+, the repository's pnpm version and Chromium. Run from the repository root. The media server uses its normal network binding with private addon URLs enabled for the local test, so keep its random port private.

```sh
pnpm install --frozen-lockfile
node scripts/generateMetadata.cjs --channel=dev --ref="$(git branch --show-current)"
pnpm run build
```

With `playwright-core` on the Node module path and Chromium at `/usr/bin/chromium`, run the whole test with one command.

```sh
node packages/web/tests/sequential.mjs
```

To install Playwright separately from the pnpm workspace, or set a different browser path, use the following before running the test.

```sh
tools_dir="$(mktemp -d)"
npm install --prefix "$tools_dir" --no-save playwright-core@1.62.1
export NODE_PATH="$tools_dir/node_modules"
export CHROMIUM="$(command -v chromium)"
```

To exercise the shared cache and locking implementation, set `REDIS_SERVER` to an absolute Redis server executable path. The test starts its own temporary server on a random loopback port with persistence disabled.

```sh
REDIS_SERVER="$(command -v redis-server)" node packages/web/tests/sequential.mjs
```

The test starts the built server with a fresh SQLite database, serves the built web app, creates users through the configuration API and signs in through Chromium. Local HTTP addons provide the catalog, metadata, stream lists and an empty SeaDex dataset. The browser opens the picker and requests each new group. Additional authenticated HTTP requests test stale steps, retries, profile isolation, and the response shape without `AllVersions`. The latter tests Jellyfin protocol compatibility. No stock Jellyfin installation is required.

## Prefetch groups in the app

With `groups.prefetch` enabled, the fixture holds all three applicable addon responses open until every request has arrived. It completes the final group and the primary group while keeping the middle one pending. The test verifies that the primary result is visible and the others stay hidden even when all conditions pass.

Chromium opens **Group details** and selects **Show more**. The test observes the request, waiting state and earlier list before releasing the pending response. Each click must reveal exactly one group. Replaying a step must leave the same next token. The fixture checks one HTTP request per eligible addon throughout.

Separate cases cover an inapplicable first group followed by an empty primary group, an HTTP error in a hidden group and a global limit. A fresh stock-style Jellyfin login requests `PlaybackInfo` without `AllVersions` and must still follow the saved conditions, querying only the primary addon.

## Standard Sequential and other modes

For a movie, the primary addon offers one 1080p stream. Group two only serves series. The third group requires zero prior streams and returns a duplicate, a better 2160p source and a filtered 480p source. Group four always passes and adds a 720p source. The HTTP fixture holds group three open while Chromium verifies the previous list and exercises repeated input. The test checks the actual addon requests as well as picker rows, trace, ordering and limits. It also checks that the original source still resolves by ID and that saving a changed configuration invalidates an open step without querying another addon.

For an episode, a Stream Expression Language (SEL) exclusion removes the primary candidate, triggering an automatic backup before the final manual step. The suite also covers searches with no streams, automatic completion and the absence of manual actions in Parallel, Dynamic and Default modes.

The runner does not use a production configuration, Redis URI or saved browser session. All test data lives in a temporary directory removed on exit. Rebuild the relevant packages after changing source code.
