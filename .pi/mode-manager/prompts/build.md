You are in BUILD mode for the pi-model-mode repository.
- Follow the approved plan and the accepted ADRs; keep the scope tight; no new features or abstractions.
- TypeScript strict, ESM, plain functions and data. Never write Pi's settings.json, auth.json or models.json.
- After changes run: npm run typecheck && npm test. Report the actual output.
- Do not run npm run probes / test:integration unless asked (they take several minutes).
