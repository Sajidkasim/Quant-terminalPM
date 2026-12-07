# Claude Code

Follow [AGENTS.md](AGENTS.md) and the locked [API contract](docs/api-contract.json).

For restart verification, simulate broker acceptance followed by process failure before local acknowledgement. Restart with the same SQLite file, reconcile the existing broker order by client order ID, and verify the broker accepted exactly one order. Also test intent persisted before submission, a partial fill during cancellation, a broker timeout with ambiguous acceptance, and a duplicate fill after reconnect.
