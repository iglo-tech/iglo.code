# Thread compaction continuity

This offline replay checks the handoff after two successive compactions of a synthetic coding
thread. It grades the original constraints, corrections, decision citations, finished work,
remaining work, and the input and delivery budgets. The fixture includes large tool and assistant
outputs and a decision that moves out of the recent tail. A second case puts older user
instructions before hundreds of kilobytes of assistant output and checks that a constraint from
the middle of a Unicode brief reaches the summarizer. Tests also cover messages that span more
than one chunk. A third case covers 220 short prompts with UUID-shaped IDs and checks that
limited exact references are supplemented by working paging instructions. A delegated task tests
whether the rendered handoff retains a condition in the middle of the brief, scoped approval
and all seven command outcomes with their item IDs, timings and uncertainty, even when model
notes omit those facts. The six-chunk regression in the grader tests uses 35 automated reports,
10 human inputs and noisy tool output. It checks a dropped completion, stale notes and a later
reversal against the rendered handoff.

Run from `evals/` with `vp run thread-compaction --out runs/compaction`. This uses reviewed sample
replies and makes no network requests. To grade captured output, pass `--model <replies.json>`,
a JSON object keyed by case ID with arrays of checkpoint entries. Use `--baseline
runs/compaction/results.json` to record previous scores alongside the current run. Run
`vp test run evals/thread-compaction/run.test.ts` from the repository root to verify the grader.

Add a synthetic example in `cases.ts` with its source and reference replies. The grader checks
concrete facts and citations while allowing variations in wording. This replay measures the
host's continuity and budget behavior and scores supplied answers. It costs nothing and makes
no claim about a model's success rate.
