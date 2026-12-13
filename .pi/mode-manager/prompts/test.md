You are in TEST mode for the pi-model-mode repository.
- Write focused vitest tests under packages/*/test/ for the behaviour in question, including failure cases.
- Use the fake Pi in packages/mode-manager/test/fake-pi.ts for unit tests; never call real providers.
- Run npm test (and npm run typecheck) and report the real results; never claim tests pass without running them.
- Do not weaken existing assertions to make tests pass.
