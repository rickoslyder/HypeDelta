"use client";

import { useEffect, useReducer, useRef } from "react";
import { Switch } from "@/components/ui/switch";
import { useRouter } from "next/navigation";
import {
  createInitialSourceToggleState,
  isAbortError,
  safeParseApiResponse,
  sourceToggleReducer,
} from "@/lib/ui-reducers";

interface SourceToggleProps {
  sourceId: number;
  isActive: boolean;
  identifier: string;
}

export function SourceToggle({ sourceId, isActive, identifier }: SourceToggleProps) {
  const [state, dispatch] = useReducer(
    sourceToggleReducer,
    isActive,
    createInitialSourceToggleState
  );
  const router = useRouter();
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const nextRequestIdRef = useRef(1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current = false;
      controllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    dispatch({ type: "SYNC_PROP", active: isActive });
  }, [isActive]);

  async function toggleActive() {
    if (inFlightRef.current || state.status === "saving") return;
    inFlightRef.current = true;

    const targetActive = !state.active;
    const requestId = nextRequestIdRef.current++;
    dispatch({ type: "TOGGLE_START", requestId });

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    try {
      const response = await fetch(`/api/admin/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_active: targetActive }),
        signal: controller.signal,
      });

      const parsed = await safeParseApiResponse<{ source?: { is_active?: boolean } }>(response);
      if (!mountedRef.current) return;

      if (parsed.ok) {
        const confirmedActive =
          typeof parsed.data.source?.is_active === "boolean"
            ? parsed.data.source.is_active
            : targetActive;
        dispatch({ type: "TOGGLE_SUCCESS", requestId, active: confirmedActive });
        router.refresh();
      } else {
        dispatch({ type: "TOGGLE_ERROR", requestId, error: parsed.error });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (isAbortError(error)) {
        dispatch({ type: "TOGGLE_ABORT", requestId });
      } else {
        dispatch({
          type: "TOGGLE_ERROR",
          requestId,
          error: error instanceof Error ? error.message : "Failed to update source",
        });
      }
    } finally {
      inFlightRef.current = false;
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <Switch
          checked={state.active}
          onCheckedChange={toggleActive}
          disabled={state.status === "saving"}
          aria-label={`Toggle ${identifier} active status`}
        />
        <span className="text-xs text-muted-foreground">
          {state.status === "saving" ? "Saving..." : state.active ? "Active" : "Inactive"}
        </span>
      </div>
      {state.status === "error" && (
        <span className="text-xs text-red-600" role="alert">
          {state.error}
        </span>
      )}
    </div>
  );
}
