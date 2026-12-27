# Offline login rehearsal

Run from the repository root with Node 22+ and the pinned CI dependencies.

```sh
node --test --test-reporter=spec packages/pulse/qa-login.test.mjs
node packages/pulse/qa/build-login.mjs web output/qa-auth-web
node packages/pulse/qa/build-login.mjs mini output/qa-auth-mini
```

The test builds fresh temporary outputs, then serves them via Playwright's offline interception at https://web.qa.invalid and https://mini.qa.invalid. Separate CLI outputs are for inspection. Targets must not already exist. This is a local-only artifact. It has no Worker, proxy, real wallet UI, chain provider, real proof signer or sender. It cannot log in by itself.

This uses Pulse's actual js/live.js, the shared experience.js and session.js with the client-mini.js entry point and the wallet adapter. Only this build rewrites login checks for the test chain (-3), binds authentication and the manifest to the same origin, and disables transactions. Source substitutions fail on unexpected dependency changes. No production build flag enables this graph. Prohibiting all requests except the known authentication methods in the private client protects against new application writes.

The suite supplies a simulated SDK account callback, returns 503 for public chain data and mocks five same-origin authentication endpoints. It checks the login UI, challenge consumption, account and session network, Mini launch-data forwarding, Web HttpOnly cookie restoration, Mini memory-only session handling, pagehide/pageshow and logout. A valid-looking synthetic proof exercises the client contract only. Server-side cryptographic verification, real wallets, iOS navigation, remote origins, release caches and live payments remain outside this test.
