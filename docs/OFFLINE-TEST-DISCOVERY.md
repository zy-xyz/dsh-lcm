# Offline test discovery boundary

`npm test` runs only the explicitly constrained `test/*.test.js` suite, with the temp-home preload:

```sh
node --import ./test/setup-temp-home.mjs --test test/*.test.js
```

The test files are reviewed offline tests; scripts that boot a real DSH profile live under `scripts/`, not `test/`. This wildcard is intentionally limited to `*.test.js` and does not discover `.mjs` runners, fixtures, or helper modules. The package's `test:dsh` and `test:dsh:owner` scripts are deliberate opt-in entry points: they append `--run-profile` to the legacy runner. Importing either runner or calling its exported CLI function with default arguments refuses before spawning any child. `test/legacy-profile-runner-safety.test.js` verifies that refusal and zero calls to the injected spawn function for both runners.

The legacy profile runners retain their real-run shutdown contract: they require awaited profile shutdown and assert the background job/request/pass maps are empty. The offline regression does not start a profile or contact Redis. Never weaken those real-run assertions to make an offline test pass.
