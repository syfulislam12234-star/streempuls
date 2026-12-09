# Remote worker VPS setup

1. In Coolify, add each VPS as a **Server**, install/verify its Docker engine, and configure the server connection. Create a resource on that server from this repository and select `docker-compose.worker-remote.yml` as the Compose file. Set its environment variables, deploy, and repeat for every VPS. Use a distinct `WORKER_NODE_ID` on each deployment.
2. Keep these values consistent across the API and every worker: `REDIS_URL`, `SUPABASE_*`, `CLOUDFLARE_R2_*`, `QUEUE_NAME`, and `STORAGE_PROVIDER`. These values must differ per VPS: `WORKER_NODE_ID` (unique) and the capacity settings `MAX_CONCURRENT_STREAMS`, `WORKER_CONCURRENCY`, `WORKER_CPUS`, and `WORKER_MEMORY` (choose values for that VPS). `MEMORY_CEILING_MB` must remain below `WORKER_MEMORY`. Never put `SUPABASE_SERVICE_ROLE_KEY` or the Redis password in any `VITE_` variable; those are server-side secrets.

## Secure the central Redis

Require Redis authentication with a strong password. Never expose port 6379 to `0.0.0.0` without a firewall. Preferred: connect the API and workers to Redis over a private network such as Tailscale or WireGuard, and have Redis listen only on its private IP. Example (replace placeholders): `redis://:<REDIS_PASSWORD>@<REDIS_PRIVATE_IP>:6379/0`.

Alternative: use Redis TLS and a firewall allow-list containing only the API and worker VPS public IPs. Example: `rediss://:<REDIS_PASSWORD>@<REDIS_TLS_HOST>:6380/0`.

## Reliability and password changes

Redis connectivity loss longer than the 30-second stream lease TTL (`backend/streamLeaseRunner.js`) makes workers stop their FFmpeg streams. Keep the VPS-to-Redis links stable. Changing the live Redis password or Redis exposure requires updating `REDIS_URL` on the API and **all** workers at the same moment, during a maintenance window.

## Verification checklist

- Confirm worker logs show `[Redis] Connected` (the current log line includes additional success text).
- Confirm `worker:heartbeat:<WORKER_NODE_ID>` appears in Redis.
- With 10 streams active on the first VPS, verify the 11th concurrent stream lands on the second VPS.
- Issue a stop command and verify it works for streams running on both VPSs.
- Shut down a VPS and observe stream behavior. **This shutdown behavior was not verified in code.**