# Who owns what

Each service has one owner, accountable for its design, its README, its
contracts and its tests, and a reviewer on every pull request that touches it.
Owning a service does not mean coding it alone — sprint stories are split
across the whole team.

| Service      | Owner                                              |
| ------------ | -------------------------------------------------- |
| gateway      | [@nour-nono](https://github.com/nour-nono)         |
| identity     | [@nour-nono](https://github.com/nour-nono)         |
| catalog      | [@Youssef-Adly](https://github.com/Youssef-Adly)   |
| inventory    | [@Youssefseddek](https://github.com/Youssefseddek) |
| booking      | [@Hajar-Elewa](https://github.com/Hajar-Elewa)     |
| payment      | [@hondAAA99](https://github.com/hondAAA99)         |
| notification | [@Vitroin](https://github.com/Vitroin)             |

§2.2 suggests five units — gateway + identity · catalog · inventory ·
booking · payment + notification — and the team has six people, so payment and
notification are owned separately rather than leaving anyone without a
service. **Confirm this split before the review**; it is one line per README
to change, and `test/unit/service-readmes.spec.ts` checks every service names
an owner from this table.

## What the owner is accountable for

- **The design.** The decisions in §2.2 that touch the service, and the
  rulings in [rulings-and-edge-cases.md](rulings-and-edge-cases.md) it
  enforces.
- **The README.** The seven headings every service carries, and a runbook that
  answers what a traveller loses while it is down, how to replay its dead
  letters, and what the kill drill measured.
- **The contracts.** The `.proto` surface it serves and the deadline on every
  call it makes — [grpc-deadlines.md](grpc-deadlines.md) is checked against
  the code by `npm run check:deadlines`.
- **The events.** What it publishes and consumes, which
  [event-catalogue.md](event-catalogue.md) states and
  `npm run check:catalogue:events` verifies against the source.
- **The tests.** The service's own suite, and the integration tests that cross
  its boundary.
