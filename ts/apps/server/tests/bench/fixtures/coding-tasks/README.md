# coding-tasks fixtures

Five minimal TypeScript/JavaScript-free coding tasks used by `suites/coding-tasks.bench.ts`.
Each directory is a complete starting repository snapshot:

- `src/` holds the file to change (or, for `write-utility`, the stub to implement);
- `test/` holds a failing `node:test` suite that states the expected behaviour;
- no `package.json` is needed: files use `.mjs` so Node runs them as ES modules.

The authoritative acceptance lives outside these directories in `_verify/verify.mjs`.
The suite copies a fixture into a throwaway git repository, lets the condition edit it,
then runs `node _verify/verify.mjs <task> <repo>`. The verifier checks the source module's
behaviour directly, so editing or deleting the repository's own tests does not turn a
wrong implementation into a pass.

Tasks:

| id | asks for | initial failure |
|---|---|---|
| `fix-func-bug` | fix percentage discount math in `finalPrice` | percentage subtracted as flat cents |
| `add-edge-case` | handle empty / whitespace-only names in `initials` | crashes on empty string |
| `fix-output-format` | implement 1024-based byte formatting in `formatBytes` | always returns bytes |
| `write-utility` | implement `parseDuration` | throws "not implemented" |
| `fix-test-assertion` | correct the wrong expected value in `test/tax.test.mjs` | assertion expects 82 instead of 83 |
