# Third Claude credential (#1074)

## Reliability change

Read optional `CLAUDE_API_TOKEN3` after the existing primary and first fallback. Keep all
three credentials independent and preserve model settings, request deadlines and the
credential pool's request-only retry boundaries. The first eligible credential retains
half the remaining header budget when backups exist; later attempts split the remainder
within the same deadline. No secret values are committed or logged.

1. Wire the third credential into configuration, clients, all Claude chains and durable
   circuit diagnostics. A new credential invalidates the old exhausted circuit scope.
2. Accept either backup as the only Claude credential in the stage Opus model profile.
3. Verify third-only routing and ordered failover with synthetic credentials; retain the
   existing pool's de-duplication and request-only retry behavior.
4. Review the exact diff, pass server static checks and established CI/Stage QA, then
   release through the hosted-only ship path and verify the deployed revision.

## Operations

The owner's existing primary and first fallback stay configured. The third secret is
provisioned separately as `CLAUDE_API_TOKEN3` in the production environment (mode 0600);
the deployment must recreate the bot container to load it. Configuration without a
matching code release does not activate the new fallback.

Account identity and verified fallback information in admin alerts are tracked separately
in GH-1061. This change adds credential capacity and leaves that alerting work open.

## Review disposition

The copied-example regression exercises the literal commented `CLAUDE_API_TOKEN3=`
line from `.env.example` and requires exit 3 before Stage startup when every Claude
credential is empty. An intermediate example with an inline comment failed this
regression; the final example passes. That intermediate example was never published
or deployed. Keeping the test tied to the literal example is intentional.

The existing Stage parser also counts comment-only credential values as nonempty,
while Compose removes inline comments. That behavior already affects the primary
Claude credential, its first backup and ZAI on main. The separate parser issue #1075
records its impact and next action. This release corrects the unpublished example
and leaves the existing parser contract unchanged; production has three real,
nonempty credentials. Prior review findings remain recorded.
