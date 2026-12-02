# ADR 0007: Shape the lead wait guard from observed session usage

The shell wait guard is a pure text classifier over a bash command, with two rules: it refuses a sleep-only wait while owned work runs and, for the lead, a leading long sleep at any time, where consecutive leading `sleep` segments count by their sum. Both rules and the threshold in `src/work-wait-guard.ts` follow real sessions. In [#187](https://github.com/taekwondodev/dev/issues/187) the threshold sits below every observed blocking sleep and above the brief pauses before a check that the user chose to keep allowed. In [#422](https://github.com/taekwondodev/dev/issues/422) a lead split a refused long sleep into consecutive `sleep` segments that each stayed below the threshold, which the sum closes. The first rule was accepted in [#145](https://github.com/taekwondodev/dev/issues/145).

Shapes the classifier does not read are accepted gaps, not defects. Background `&` is deliberately allowed: the observed usages were legitimate, and the reported case ran its background work on a remote host where no local guard could see it. Closing gaps speculatively would turn the guard into a general shell-loop detector and block legitimate commands that no session has shown to be a problem.

Extend the contract only from real usage: a new refused shape, a different threshold or a child-side rule needs occurrences in actual sessions, retrieved and cited the way #187 does, that show the agent blocking its turn in that shape. A hypothetical bypass found by reading the classifier is not sufficient evidence.

Read this record before changing the wait guard's classifier, threshold, refusal messages or the set of agents it applies to.
