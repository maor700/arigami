# Frozen reference: the gatekeeper before the adapter split

A verbatim copy of `extensions/gatekeeper/lib` and `tools` as they were when every service lived in the one extension.
Only `test/gatekeeper-equivalence.test.ts` imports it: it runs the same tool calls through this copy and through the
core + adapters, against the same local mock services, and compares the decisions, the results, the audit lines and
the service calls. Never edit it; delete it together with that test once the split has shipped.
