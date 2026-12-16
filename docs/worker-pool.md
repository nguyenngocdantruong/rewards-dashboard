# Cluster worker pool

This is an opt-in alternative to the long-lived v4.3.2 bot. Existing Compose files continue to use the Control API. The new standalone file is `compose.pool.yaml`. Test with a separate Central instance, cluster ID, accounts, session files, ports and data directories before any cutover.

## Operating model

- One Central command creates one queued job. The dashboard reserves all requested emails before it returns. The FIFO queue defaults to two active jobs. The bot setting `clusters` still controls parallel accounts inside each job.
- Every new job rechecks current Central permissions before launching. A single job receives only its assigned credentials and a private SQLite session directory. The host copies back the selected v4.3.2 session and region records on completion. A failed cleanup holds the slot and retries every five seconds.
- The requesting user can stop the job or opt into detailed logs. Other authorized Central viewers see only the status of accounts shared with them. The trusted cluster operator can manage the full roster and stop any job. Local and scheduled jobs appear in the cluster dashboard. Per-job Central streams are for Central commands.
- The cluster posts progress at approximately 500 ms intervals even when the bot has no output. Central delivers SSE on `/api/events`. Disable buffering on any reverse proxy. The browser flags a missing update after 3.5 seconds. On reconnect it gets a permission-checked replay. The Central buffer holds up to 1,000 rows per job for about 15 minutes after completion. Retries reuse sequence numbers. Buffers are bounded and in memory. Outages, restarts and high volume can lose rows.
- Queue and locks survive a dashboard restart. In-flight workers are cleaned up and recorded as interrupted. They are never automatically rerun. The local scheduler works through the same pool. Recheck any saved account exclusions after roster migration. The bot's Control API, cron, diagnostic files and session-management endpoints are not running in this mode.
- The v4.3.2 worker launches its compiled script directly. It forces headless mode, the private sessions path and unfiltered console output for lifecycle tracking. The pool filters sensitive lines before forwarding. Managed workers receive disabled webhook settings with empty destinations and tokens. Central sends account completion messages using each owner’s Telegram settings. For standalone pools, bot webhooks remain a single operator configuration.

## Deployment on Linux

1. After existing runs finish, back up the dashboard volume, bot config, session database and key material. Keep the old deployment available for rollback. Never run both schedulers or both controllers on the same accounts.
2. Update Central first. Prepare a separate environment file outside the repository with the variables below. Use a trusted operator account. Keep the 32-byte encryption key in a secret store. Losing it prevents recovery of the encrypted roster, settings and exported account backups.
3. The host runner needs Node 22.13+ or 24, a working local Docker CLI and the existing image `ghcr.io/thenetsky/microsoft-rewards-script:4.3.2`. It will never pull the image on a user request. Use a dedicated service account with access to the local engine. Run `node rewards-dashboard/lib/runnerSocket.js` under a service supervisor with only POOL_HOST_DATA, POOL_SLOTS, TZ and the normal host process environment. It creates a private Unix socket under POOL_HOST_DATA/ipc. Only the dashboard should have access. After a crash, remove a stale socket only after confirming there is no active broker.
4. Use the standalone Compose file with the same POOL_HOST_DATA and POOL_SLOTS. The dashboard gets the broker socket directory read-only. It has no Docker socket. The dashboard listens on host loopback through Compose. Protect any reverse proxy with TLS. The new volume starts empty. To migrate old sessions, use an offline consistent SQLite backup of sessions.db as POOL_HOST_DATA/workers/sessions.db, owned by the runner, before launching the first worker. Protect that directory with mode 0700. Session storage and historical activity are outside the encrypted account vault.
5. Open Accounts. Import a dedicated file containing only ACCOUNT_N_* variables or add accounts individually. Import and restore add missing emails only. Remove the import mount after migration. The encrypted backup covers the roster, including proxy credentials. It does not include cookies, config or history. Removing an account keeps its history and sessions. The dashboard seeds config from POOL_CONFIG_FILE on first use, then stores changes in SQLite. Configure Cluster sync and send a new snapshot after approval. Pool snapshots omit passwords and TOTP secrets. Recheck shares before enabling remote runs.
6. Verify one test account first. Then run two disjoint selections, verify stop isolation and session reuse, and check a queued third job. Confirm resource usage before increasing slots. To roll back, wait for jobs to drain, stop the pool and restore the previous controller, config, session backup and dashboard volume.

| Variable | Meaning |
| --- | --- |
| POOL_HOST_DATA | Absolute host directory for the broker and worker sessions |
| POOL_DASHBOARD_DATA | Optional absolute path to the migrated dashboard directory. Defaults to a new Compose volume. |
| POOL_SLOTS | Same positive integer on both sides, default 2, maximum 32 |
| POOL_USERNAME, POOL_PASSWORD | Cluster admin Basic Auth credentials |
| POOL_KEY | 64 random hexadecimal characters, for example the output of openssl rand -hex 32 |
| POOL_CONFIG_FILE | Absolute host path to a valid v4.3.2 config.json |
| POOL_IMPORT_FILE | Optional absolute path to a dedicated account import file |
| POOL_PORT | Local dashboard port, default 8890 |

## Offline tests

From the repository root run `node --test rewards-dashboard/test/*.test.js reward-dashboard-back/test/*.test.js`. The integration test uses temporary data, synthetic users, a stub worker and an empty executable search path. It exercises both servers and measures SSE delivery on loopback. Real image startup, external services and production network latency require separate validation.
