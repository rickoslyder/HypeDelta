"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import Link from "next/link";
import type { OperationId } from "@hypedelta/core";
import {
  createInitialOperationsState,
  createServerStatusPoller,
  isAbortError,
  isOperationDisabledInUI,
  operationsReducer,
  safeParseApiResponse,
  shouldPollServerStatus,
  SERVER_STATUS_POLL_INTERVAL_MS,
  type OperationSlotView,
  type ServerStatusPoller,
} from "@/lib/ui-reducers";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ArrowLeft,
  Play,
  RefreshCw,
  Zap,
  FileText,
  Loader2,
  CheckCircle,
  XCircle,
  X,
} from "lucide-react";

export default function OperationsPage() {
  const [state, dispatch] = useReducer(operationsReducer, undefined, createInitialOperationsState);
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const controllersRef = useRef<Map<OperationId, AbortController>>(new Map());
  const pollerRef = useRef<ServerStatusPoller | null>(null);
  const mountedRef = useRef(true);
  const nextRequestIdRef = useRef(1);

  const refreshServerStatus = useCallback(async () => {
    const poller = pollerRef.current;
    if (!poller) return;
    setIsRefreshingStatus(true);
    try {
      await poller.probe();
    } finally {
      if (mountedRef.current) {
        setIsRefreshingStatus(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const poller = createServerStatusPoller({
      intervalMs: SERVER_STATUS_POLL_INTERVAL_MS,
      fetchStatus: (signal) => fetch("/api/admin/pipeline", { signal }),
      onSync: (activeOperations) => {
        if (!mountedRef.current) return;
        dispatch({ type: "SYNC_SERVER_STATUS", activeOperations });
      },
    });
    pollerRef.current = poller;
    void poller.probe();

    const controllers = controllersRef.current;
    return () => {
      mountedRef.current = false;
      poller.dispose();
      pollerRef.current = null;
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    };
  }, []);

  const hasServerActive = shouldPollServerStatus(state);

  useEffect(() => {
    pollerRef.current?.setPolling(hasServerActive);
  }, [hasServerActive]);

  const runOperation = async (operation: OperationId, options: Record<string, unknown> = {}) => {
    if (isOperationDisabledInUI(state, operation)) return;

    const requestId = nextRequestIdRef.current++;
    dispatch({ type: "START", operation, requestId });

    const controller = new AbortController();
    controllersRef.current.set(operation, controller);

    try {
      const response = await fetch(`/api/admin/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
        signal: controller.signal,
      });

      const parsed = await safeParseApiResponse<{ message?: string; error?: string }>(response);
      if (!mountedRef.current) return;

      if (!parsed.ok) {
        dispatch({
          type: "FAIL",
          operation,
          requestId,
          error: parsed.error,
        });
        // Re-sync server status on HTTP 409 conflict so active operations are tracked and polled
        if (parsed.status === 409) {
          void pollerRef.current?.probe();
        }
      } else {
        dispatch({
          type: "SUCCEED",
          operation,
          requestId,
          message: typeof parsed.data.message === "string" ? parsed.data.message : "Operation completed",
          details: parsed.data as Record<string, unknown>,
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (isAbortError(error)) {
        dispatch({ type: "ABORT", operation, requestId });
        // Server job may still be running after client stops waiting; re-sync immediately
        void pollerRef.current?.probe();
      } else {
        dispatch({
          type: "FAIL",
          operation,
          requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (controllersRef.current.get(operation) === controller) {
        controllersRef.current.delete(operation);
      }
    }
  };

  const cancelOperation = (operation: OperationId) => {
    const controller = controllersRef.current.get(operation);
    if (controller) {
      controller.abort();
    }
  };

  const fetchDisabled = isOperationDisabledInUI(state, "fetch");
  const processDisabled = isOperationDisabledInUI(state, "process");
  const synthesizeDisabled = isOperationDisabledInUI(state, "synthesize");
  const pipelineDisabled = isOperationDisabledInUI(state, "pipeline");

  return (
    <div className="w-full px-4 md:px-8 lg:px-12 py-8">
      {/* Back link */}
      <Link
        href="/admin"
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mb-6"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Admin
      </Link>

      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold mb-2">Operations</h1>
          <p className="text-muted-foreground">
            Trigger data pipeline operations manually.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {state.serverActive.length > 0 && (
            <Badge variant="secondary" className="gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Server running: {state.serverActive.join(", ")}
            </Badge>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshServerStatus()}
            disabled={isRefreshingStatus}
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${isRefreshingStatus ? "animate-spin" : ""}`} />
            Refresh status
          </Button>
        </div>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        {/* Fetch Operation */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <RefreshCw className="h-5 w-5" />
              Fetch Content
            </CardTitle>
            <CardDescription>
              Fetch new content from all active sources (Twitter, Substack, etc.)
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => runOperation("fetch", { days: 1 })}
                disabled={fetchDisabled}
              >
                {state.slots.fetch.status === "running" ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 mr-2" />
                )}
                Fetch (1 day)
              </Button>
              <Button
                variant="outline"
                onClick={() => runOperation("fetch", { days: 7 })}
                disabled={fetchDisabled}
              >
                Fetch (7 days)
              </Button>
              {state.slots.fetch.status === "running" && (
                <Button variant="ghost" size="sm" onClick={() => cancelOperation("fetch")}>
                  Cancel wait
                </Button>
              )}
            </div>
            <OperationSlotDisplay
              slot={state.slots.fetch}
              onDismiss={() => dispatch({ type: "DISMISS", operation: "fetch" })}
            />
          </CardContent>
        </Card>

        {/* Process Operation */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Zap className="h-5 w-5" />
              Process Content
            </CardTitle>
            <CardDescription>
              Extract claims from unprocessed content using AI
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => runOperation("process", { limit: 50 })}
                disabled={processDisabled}
              >
                {state.slots.process.status === "running" ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 mr-2" />
                )}
                Process (50 items)
              </Button>
              <Button
                variant="outline"
                onClick={() => runOperation("process", { limit: 200 })}
                disabled={processDisabled}
              >
                Process (200 items)
              </Button>
              {state.slots.process.status === "running" && (
                <Button variant="ghost" size="sm" onClick={() => cancelOperation("process")}>
                  Cancel wait
                </Button>
              )}
            </div>
            <OperationSlotDisplay
              slot={state.slots.process}
              onDismiss={() => dispatch({ type: "DISMISS", operation: "process" })}
            />
          </CardContent>
        </Card>

        {/* Synthesize Operation */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Synthesize
            </CardTitle>
            <CardDescription>
              Generate weekly synthesis and digest from extracted claims
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => runOperation("synthesize", { days: 7 })}
                disabled={synthesizeDisabled}
              >
                {state.slots.synthesize.status === "running" ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 mr-2" />
                )}
                Synthesize (7 days)
              </Button>
              <Button
                variant="outline"
                onClick={() => runOperation("synthesize", { days: 14 })}
                disabled={synthesizeDisabled}
              >
                Synthesize (14 days)
              </Button>
              {state.slots.synthesize.status === "running" && (
                <Button variant="ghost" size="sm" onClick={() => cancelOperation("synthesize")}>
                  Cancel wait
                </Button>
              )}
            </div>
            <OperationSlotDisplay
              slot={state.slots.synthesize}
              onDismiss={() => dispatch({ type: "DISMISS", operation: "synthesize" })}
            />
          </CardContent>
        </Card>

        {/* Full Pipeline */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Play className="h-5 w-5" />
              Full Pipeline
            </CardTitle>
            <CardDescription>
              Run the complete pipeline: fetch → process → synthesize
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-2">
              <Button
                onClick={() => runOperation("pipeline", { days: 7, limit: 100 })}
                disabled={pipelineDisabled}
                className="flex-1"
              >
                {state.slots.pipeline.status === "running" ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 mr-2" />
                )}
                Run Full Pipeline
              </Button>
              {state.slots.pipeline.status === "running" && (
                <Button variant="ghost" size="sm" onClick={() => cancelOperation("pipeline")}>
                  Cancel wait
                </Button>
              )}
            </div>
            <OperationSlotDisplay
              slot={state.slots.pipeline}
              onDismiss={() => dispatch({ type: "DISMISS", operation: "pipeline" })}
            />
          </CardContent>
        </Card>
      </div>

      {/* Operation Notes */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Notes</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p>• <strong>Fetch</strong>: Retrieves new content from Twitter, Substack, and other sources.</p>
          <p>• <strong>Process</strong>: Uses AI to extract claims, predictions, and signals from content.</p>
          <p>• <strong>Synthesize</strong>: Aggregates claims into topic syntheses and generates the weekly digest.</p>
          <p>• Operations can take several minutes depending on the amount of content.</p>
        </CardContent>
      </Card>
    </div>
  );
}

function OperationSlotDisplay({
  slot,
  onDismiss,
}: {
  slot: OperationSlotView;
  onDismiss: () => void;
}) {
  if (slot.status === "idle" || slot.status === "running") {
    return null;
  }

  const isSuccess = slot.status === "succeeded";

  return (
    <div
      className={`p-3 rounded-md ${
        isSuccess ? "bg-green-50 dark:bg-green-950/30" : "bg-red-50 dark:bg-red-950/30"
      }`}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="flex items-center gap-2">
          {isSuccess ? (
            <CheckCircle className="h-4 w-4 text-green-600" />
          ) : (
            <XCircle className="h-4 w-4 text-red-600" />
          )}
          <span className={`text-sm font-medium ${isSuccess ? "text-green-600" : "text-red-600"}`}>
            {isSuccess ? "Success" : "Failed"}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss result"
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {slot.status === "succeeded" && (
        <>
          <p className="text-sm text-muted-foreground">{slot.message}</p>
          {slot.details && (
            <div className="mt-2 text-xs text-muted-foreground">
              <pre className="whitespace-pre-wrap">
                {JSON.stringify(slot.details, null, 2)}
              </pre>
            </div>
          )}
        </>
      )}
      {slot.status === "failed" && (
        <p className="text-sm text-red-600">{slot.error}</p>
      )}
    </div>
  );
}
