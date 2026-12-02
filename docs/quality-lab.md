# Quality lab

The quality lab turns errors the system reports into tracked work (#38). Each source has a command under
`scripts/findings/` that reads it into public-safe findings and hands them to the shared filer
(`scripts/findings/github.ts`). The filer drops findings already filed (a finding is skipped when any of its
fingerprints is), prints a preview for review, and files the batch only when its reviewed id is passed back
(#21, "Findings are reviewed before they are filed in a batch"). At most 10 findings are filed from one
batch; the rest show as overflow and come up on the next run.

## GlitchTip

```
make glitchtip-issues ORG=<org> PROJECT=<project> REPO=<owner/name>
make glitchtip-issues ORG=<org> PROJECT=<project> REPO=<owner/name> CONFIRM=<batch id>
```

`ORG` and `PROJECT` are the GlitchTip organization and project slugs; `REPO` is the GitHub repository. Without
`CONFIRM` the command reads every unresolved issue of the project and prints the preview (each finding, the
repository, the labels `source:glitchtip` and `kind:bug`, the batch id and the command to run again), filing
nothing. `CONFIRM=<batch id>` files that batch. An id that does not match the current batch, for example
because a new finding appeared since the preview, files nothing: preview again and review the new batch.

The token is never printed: the filer redacts it from `gh` failures, the command replaces it with `***` in
reader errors and issue URLs, and the run stops before planning, with no `gh` call, if a finding or the `ORG`,
`PROJECT` or `REPO` value contains it.

### What must already exist

- A running GlitchTip at `GLITCHTIP_URL` (default `http://127.0.0.1:8000`);
  it is not part of this repository's compose file.
- A token with `event:read` on the project, in `GLITCHTIP_TOKEN`.
- An authenticated `gh` that can create issues in `REPO`.
- The labels `source:glitchtip` and `kind:bug` in `REPO`.
- One run at a time: no two filing runs at once.

## SonarQube

```
make sonar-issues PROJECT=<key> REPO=<owner/name>
make sonar-issues PROJECT=<key> REPO=<owner/name> CONFIRM=<batch id>
```

`PROJECT` is the SonarQube project key; `REPO` is the GitHub repository. Without `CONFIRM` the command reads
every unresolved issue of the project, groups them into one finding per rule (sorted by rule) and prints the
preview with the labels `source:sonarqube` and `kind:debt`, filing nothing. `CONFIRM=<batch id>` and a stale
id work as for GlitchTip above, and the token is kept out of every output the same way: the run stops before
planning, with no `gh` call, if a finding or the `PROJECT` or `REPO` value contains it.

### What must already exist

- A running SonarQube at `SONAR_URL` (default `http://127.0.0.1:9000`) with the project already analysed;
  it is not part of this repository's compose file.
- A token with permission to read the project's issues, in `SONAR_TOKEN`.
- An authenticated `gh` that can create issues in `REPO`.
- The labels `source:sonarqube` and `kind:debt` in `REPO`.
- One SonarQube project per GitHub repository, so a finding's fingerprint is unique in `REPO`.
- One run at a time: no two filing runs at once.
