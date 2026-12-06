/**
 * Cloud Scheduler starts the job every 15 minutes and a run can take hours, so each execution takes a lock object in
 * one GCS bucket first and exits when another execution holds it. The job's service account can touch only that
 * bucket: scanned code that reaches the metadata server gets a token that can read no secret and no job config.
 * Only when FIXER_LOCK_BUCKET is set (in Cloud Run); a local run takes no lock.
 */

const METADATA_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const LOCK_OBJECT = 'fixer.lock';

export interface Lock {
  release(): Promise<void>;
}

/** The lock, `held` when another live execution has it, or null when no bucket is configured. */
export type LockResult = Lock | 'held' | null;

async function accessToken(fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(METADATA_TOKEN, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!res.ok) throw new Error(`metadata token ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

export async function acquireLock(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<LockResult> {
  const bucket = env.FIXER_LOCK_BUCKET?.trim();
  if (!bucket) return null;
  const staleMs = Number(env.FIXER_LOCK_STALE_HOURS ?? '25') * 3_600_000;
  const objectUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${LOCK_OBJECT}`;
  const auth = async (): Promise<Record<string, string>> => ({ authorization: `Bearer ${await accessToken(fetchImpl)}` });

  for (let attempt = 0; attempt < 2; attempt++) {
    const create = await fetchImpl(
      `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${LOCK_OBJECT}&ifGenerationMatch=0`,
      { method: 'POST', headers: { ...(await auth()), 'content-type': 'text/plain' }, body: env.CLOUD_RUN_EXECUTION ?? 'local' },
    );
    if (create.ok) {
      const { generation } = (await create.json()) as { generation: string };
      return {
        async release() {
          const res = await fetchImpl(`${objectUrl}?ifGenerationMatch=${generation}`, { method: 'DELETE', headers: await auth() });
          if (!res.ok && res.status !== 404 && res.status !== 412) throw new Error(`release lock ${res.status}`);
        },
      };
    }
    if (create.status !== 412) throw new Error(`take lock ${create.status}`);
    const meta = await fetchImpl(objectUrl, { headers: await auth() });
    if (meta.status === 404) continue;
    if (!meta.ok) throw new Error(`read lock ${meta.status}`);
    const { generation, timeCreated } = (await meta.json()) as { generation: string; timeCreated: string };
    if (now() - Date.parse(timeCreated) < staleMs) return 'held';
    // Older than the task timeout: its execution is gone without releasing it.
    await fetchImpl(`${objectUrl}?ifGenerationMatch=${generation}`, { method: 'DELETE', headers: await auth() });
  }
  return 'held';
}
