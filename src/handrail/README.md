# src/handrail

The agent runtime from [handrail](https://github.com/isaiahbjork/handrail): tool policies, the approval queue, the SQLite ledger, budgets, tapes (record and replay) and the eval report shape.

These files are copied unchanged from handrail's `src/` at commit [`d545d45`](https://github.com/isaiahbjork/handrail/tree/d545d4534bfe10f9befe9fea5af9fa3e4d05290e/src). handrail is not published to npm, so it is vendored here rather than installed. Nothing in this folder knows about guests, rentals or channels; frontdesk's own code is one level up. To update, copy the newer files over and run the tests.
