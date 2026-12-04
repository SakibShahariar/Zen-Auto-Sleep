# Instructions for AI Coding Agents

These instructions apply to the entire repository.

## Sine Mod Manifest and Versioning

- Every Sine-distributed mod must include a valid `version` field in its root `theme.json`. Never publish or commit a Sine mod manifest without it.
- Use semantic versioning (`MAJOR.MINOR.PATCH`) unless this project already documents a different established versioning scheme.
- Bump the version for every published update that changes user-visible behavior, styling, scripts, preferences, compatibility, or installation/update metadata. Do not bump for unrelated repository maintenance that does not change the distributed mod.
- Keep the manifest version aligned with the mod's actual state; do not reuse a version for different published contents.
- Where the Sine manifest/update mechanism supports `updatedAt`, include it and advance it whenever publishing an update so update detection can recognize the newer manifest. Use a real UTC timestamp; do not invent a future date.
- Validate `theme.json` as JSON and check that `version` is present and valid before committing or publishing. Verify the final manifest from the target branch after the write.
