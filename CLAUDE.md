# Audit method benchmark

Start with [the demo](README.md) and [the benchmark contract](docs/benchmark.md).
The project compares how different audit methods discover and explain defects,
what they miss and what each attempt costs. Methods choose their own work.
Operation Auditor is one participant. Its command vocabulary belongs in its adapter.

- Freeze the task and repository independently of any method. Give each method
  the same public inputs. Keep history, keys, case labels and prior answers out.
- Keep adjudication independent. Preserve failures, unresolved cases and missing
  measurements. Separate development and held-out results. A source byte count
  cannot establish model usage.
- To add a method, start with an external adapter. To change the harness, check
  both a shared detection and a miss unique to one method. Treat the published
  fixtures as demonstrations. Use fresh held-out cases for quality claims.

For delivery follow [docs/closeout.md](docs/closeout.md). Run `npm run verify`
before committing. Use a pull request and wait for the required `checks` job.
