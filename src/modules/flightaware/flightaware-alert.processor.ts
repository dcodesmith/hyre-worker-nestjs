import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject } from "@nestjs/common";
import { Job, UnrecoverableError } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import {
  CREATE_FLIGHT_ALERT_JOB,
  DISABLE_FLIGHT_ALERT_JOB,
  FLIGHT_ALERTS_QUEUE,
} from "../../config/constants";
import { captureTerminalJobFailure } from "../infra/queue-infra/bullmq-telemetry";
import { FlightAwareApiException, FlightRecordNotFoundException } from "./flightaware.error";
import type { DisableFlightAlertJobData, FlightAlertJobData } from "./flightaware-alert.interface";
import { FlightAwareAlertService } from "./flightaware-alert.service";

type FlightAlertsQueueJobData = FlightAlertJobData | DisableFlightAlertJobData;

@Processor(FLIGHT_ALERTS_QUEUE)
export class FlightAlertProcessor extends WorkerHost {
  constructor(
    private readonly flightAwareAlertService: FlightAwareAlertService,
    @Inject(PinoLogger) private readonly logger: PinoLogger,
  ) {
    super();
    this.logger.setContext(FlightAlertProcessor.name);
  }

  async process(job: Job<FlightAlertsQueueJobData, void, string>): Promise<{ success: boolean }> {
    this.logger.info(
      {
        jobName: job.name,
        jobId: job.id,
        flightId: job.data.flightId,
      },
      "Processing flight alert job",
    );

    try {
      if (job.name === CREATE_FLIGHT_ALERT_JOB) {
        const data = job.data as FlightAlertJobData;
        const alertId = await this.flightAwareAlertService.getOrCreateFlightAlert(data.flightId, {
          flightNumber: data.flightNumber,
          departureTime: new Date(data.departureTime),
          originCode: data.originCode,
          originTimezone: data.originTimezone,
          destinationCode: data.destinationCode,
          destinationIATA: data.destinationIATA,
        });

        this.logger.info(
          { flightId: data.flightId, alertId },
          alertId
            ? "Flight alert created successfully"
            : "Flight alert skipped (no active paid bookings)",
        );

        return { success: true };
      }

      if (job.name === DISABLE_FLIGHT_ALERT_JOB) {
        const data = job.data as DisableFlightAlertJobData;
        await this.flightAwareAlertService.disableFlightAlert(data.alertId);
        return { success: true };
      }

      throw new Error(`Unknown flight alert job type: ${job.name}`);
    } catch (error) {
      this.logger.error(
        {
          jobName: job.name,
          jobId: job.id,
          flightId: job.data.flightId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        "Failed to process flight alert job",
      );
      if (
        error instanceof FlightRecordNotFoundException ||
        (error instanceof FlightAwareApiException && error.isPermanent)
      ) {
        throw new UnrecoverableError(error.message);
      }

      throw error; // Re-throw to trigger retry mechanism
    }
  }

  @OnWorkerEvent("completed")
  onCompleted(job: Job<FlightAlertsQueueJobData>): void {
    const duration = job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : "N/A";
    this.logger.info(
      { jobName: job.name, jobId: job.id, durationMs: duration, flightId: job.data.flightId },
      "Job completed",
    );
  }

  @OnWorkerEvent("failed")
  onFailed(job: Job<FlightAlertsQueueJobData> | undefined, error: Error): void {
    captureTerminalJobFailure(job, error, FLIGHT_ALERTS_QUEUE);
    if (!job) {
      this.logger.error(
        { error: error.message, stack: error.stack },
        "Job failed with no job context",
      );
      return;
    }

    this.logger.error(
      {
        jobName: job.name,
        jobId: job.id,
        flightId: job.data.flightId,
        error: error.message,
        stack: error.stack,
        attempts: job.attemptsMade,
        maxAttempts: job.opts.attempts,
      },
      "Job failed",
    );
  }

  @OnWorkerEvent("active")
  onActive(job: Job<FlightAlertsQueueJobData>): void {
    this.logger.info(
      {
        jobName: job.name,
        jobId: job.id,
        attempt: job.attemptsMade + 1,
        flightId: job.data.flightId,
      },
      "Job started",
    );
  }

  @OnWorkerEvent("stalled")
  onStalled(jobId: string): void {
    this.logger.warn({ jobId }, "Job stalled");
  }

  @OnWorkerEvent("progress")
  onProgress(job: Job<FlightAlertsQueueJobData>, progress: number | object): void {
    this.logger.debug(
      { jobName: job.name, jobId: job.id, flightId: job.data.flightId, progress },
      "Job progress",
    );
  }
}
