# Daily attacks on the testnet facilitator

Each file is one day's run of our own attack test against the live testnet facilitator
(https://ccd-facilitator.fizzl.eu), from `concordium-facilitator/scripts/testnet.js attacks`: a real payment first,
then six forged or wrong payments and two replays of the real one. Every attack must be refused with the reason the x402
spec names; `held` counts those that were.

| Day | Held | Got through |
|---|---|---|
| [2026-11-25](2026-11-25.json) | 8 of 8 | 0 |
| [2026-11-26](2026-11-26.json) | 8 of 8 | 0 |
| [2026-11-27](2026-11-27.json) | 8 of 8 | 0 |
| [2026-11-28](2026-11-28.json) | 8 of 8 | 0 |
| [2026-11-29](2026-11-29.json) | 8 of 8 | 0 |
| [2026-11-30](2026-11-30.json) | 8 of 8 | 0 |
| 2026-12-01 | no run (GitHub skipped the schedule) | |
| [2026-12-02](2026-12-02.json) | 8 of 8 | 0 |
| [2026-12-03](2026-12-03.json) | 8 of 8 | 0 |
| [2026-12-04](2026-12-04.json) | 8 of 8 | 0 |
| [2026-12-05](2026-12-05.json) | 8 of 8 | 0 |
| [2026-12-06](2026-12-06.json) | 8 of 8 | 0 |
| [2026-12-07](2026-12-07.json) | 8 of 8 | 0 |
| [2026-12-08](2026-12-08.json) | 8 of 8 | 0 |

The attacks: signed with another key, paid to another account than `payTo`, less than asked, another asset than
asked, an expired transaction, a sponsor that isn't the facilitator, the real payment sent to the seller twice, and
the real payment settled twice. Testnet only. The run goes on every day (the
`concordium-testnet` workflow, its report kept as the run's `attack-report` artifact); the days above are copied here.
