import type { Queue } from 'bullmq';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import { type GooglePushFailures, PushFailureReceiptCodec } from './push-failure.ts';
import type { GoogleSyncJobData } from './sync-queue.ts';

interface RetryPlan {
  receiptId: number;
  action: 'create' | 'update' | 'delete';
  method: 'retry_failed_job' | 'restore_from_receipt';
  attempts: 5;
  applied: boolean;
}

/** One explicit operator action starts one bounded budget; no cron or automatic failure handler calls this. */
export async function retryFailedGooglePush(
  queue: Pick<Queue<GoogleSyncJobData>, 'getJob' | 'add'>,
  syncRepo: GoogleSyncRepository,
  failures: GooglePushFailures,
  receiptId: number,
  apply = false,
): Promise<RetryPlan> {
  const row = syncRepo.getLogById(receiptId);
  const parsed = PushFailureReceiptCodec.safeParse(row?.details);
  if (!parsed.success) throw new Error('No Google push failure receipt at this id');
  const receipt = parsed.data;
  const data: GoogleSyncJobData = { ...receipt.payload, failureLogId: receiptId };
  failures.assertRetryCurrent(receiptId, failures.capture(data));
  const recoveryId = `google-push-repair-${receiptId}`;
  const retained = await queue.getJob(receipt.jobId);
  const job =
    retained && failures.capture(retained.data)?.fingerprint === receipt.fingerprint
      ? retained
      : await queue.getJob(recoveryId);
  if (job && failures.capture(job.data)?.fingerprint !== receipt.fingerprint) {
    throw new Error('The repair job id belongs to a different target');
  }
  if (job && (await job.getState()) !== 'failed')
    throw new Error('The retained job is not failed; no duplicate repair queued');
  if (job && job.opts.attempts !== 5)
    throw new Error('The retained job does not have the supported five-attempt budget');
  const result: RetryPlan = {
    receiptId,
    action: receipt.payload.action,
    method: job ? 'retry_failed_job' : 'restore_from_receipt',
    attempts: 5,
    applied: apply,
  };
  if (!apply) return result;
  if (job) {
    await job.updateData(data);
    await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
  } else {
    await queue.add(data.type, data, {
      jobId: recoveryId,
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    });
  }
  return result;
}
