import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveIdleCompactionDelayMinutes, // t3code-zh-overlay
  resolveProjectProviderInstanceEnabled,
  type ProviderInstanceId, // t3code-zh-overlay
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Idle minutes from the instance's delay, "cache" for a Claude instance set to compact // t3code-zh-overlay
 * before the cache expires, or null when the instance does not compact idle threads. // t3code-zh-overlay
 */ // t3code-zh-overlay
function idleCompactionTiming(
  // t3code-zh-overlay
  current: Parameters<typeof resolveIdleCompaction>[0], // t3code-zh-overlay
  instanceId: ProviderInstanceId, // t3code-zh-overlay
): number | "cache" | null {
  // t3code-zh-overlay
  const mode = resolveIdleCompaction(current, instanceId); // t3code-zh-overlay
  if (mode === "off") return null; // t3code-zh-overlay
  const delayMinutes = resolveIdleCompactionDelayMinutes(current, instanceId); // t3code-zh-overlay
  if (delayMinutes !== null) return delayMinutes; // t3code-zh-overlay
  const driver = Object.hasOwn(current.providerInstances, instanceId) // t3code-zh-overlay
    ? current.providerInstances[instanceId]?.driver // t3code-zh-overlay
    : instanceId; // t3code-zh-overlay
  return driver === "claudeAgent" && mode === "beforeCacheExpires" ? "cache" : null; // t3code-zh-overlay
} // t3code-zh-overlay

/** // t3code-zh-overlay
 * Beta: when a run completes on an instance with an idle delay, or on Claude set to compact // t3code-zh-overlay
 * before the cache expires, waits for the delay or the cache window and sends `/compact` as // t3code-zh-overlay
 * a visible T3 Code turn. Timers live in memory, so a restart skips waiting compactions. // t3code-zh-overlay
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        if (
          idleCompactionTiming(current, thread.providerInstanceId) === null || // t3code-zh-overlay
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const timing = idleCompactionTiming(current, records.thread.providerInstanceId); // t3code-zh-overlay
        if (
          timing === null || // t3code-zh-overlay
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs, timing === "cache" ? null : timing); // t3code-zh-overlay
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });
  return { start };
});
