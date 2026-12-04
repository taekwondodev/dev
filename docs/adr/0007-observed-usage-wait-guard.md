# ADR 0007: Shape the lead wait guard from observed session usage

- **Evidence-driven classifier:** The wait-only rule ([#145](https://github.com/taekwondodev/dev/issues/145)), the 30s leading-sleep threshold ([#187](https://github.com/taekwondodev/dev/issues/187)), and summing consecutive leading sleeps ([#422](https://github.com/taekwondodev/dev/issues/422)) are all derived from observed real-session failures.
- **Accepted gaps:** Unparsed shell shapes and background `&` are deliberately allowed. Speculatively closing bypasses would turn a narrow guard into a general shell-loop detector that blocks legitimate commands.
- **Governance rule:** Any new refused shape, threshold change, or child-side rule requires cited occurrences from real sessions showing the agent blocking its turn. Hypothetical bypasses found by reading the classifier are not sufficient evidence.
