# Gemini contract audit

Review [AGENTS.md](AGENTS.md) and the draft [API contract](docs/api-contract.json) before implementation starts. Report a verdict, severity and evidence for each finding, a concrete failure sequence, and the exact contract change needed for each blocking issue.

Review concurrent bots sharing account risk, entry reservations, stale inputs, loss and trailing limits, bot and command transitions, Pause versus Flatten, emergency latch and reset, ownership under broker netting and manual fills, and restart recovery when broker acceptance is ambiguous. Check each dashboard view against the JSON examples.
