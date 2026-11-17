# Review rules

Howler (the review gate) reads this file on every `mandrill review`.
Write the conventions and risks that matter in this repository.

- Public functions validate their inputs and fail with a clear error.
- New behavior comes with tests; changed behavior updates its tests.
- No secrets, tokens or credentials in code, config or logs.
