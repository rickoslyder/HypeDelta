"use client";

import { Suspense, useEffect, useReducer, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Lock, Loader2, AlertCircle } from "lucide-react";
import {
  createInitialLoginState,
  isAbortError,
  loginReducer,
  mapLoginHttpError,
  safeParseApiResponse,
  sanitizeRedirectPath,
} from "@/lib/ui-reducers";

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [password, setPassword] = useState("");
  const initialError =
    searchParams.get("error") === "not-configured"
      ? "Admin access is not configured. Set ADMIN_PASSWORD and ADMIN_SESSION_SECRET to enable login."
      : null;
  const [state, dispatch] = useReducer(loginReducer, initialError, createInitialLoginState);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || state.status === "submitting" || state.status === "redirecting") return;
    inFlightRef.current = true;

    const requestId = nextRequestIdRef.current++;
    dispatch({ type: "SUBMIT_START", requestId });

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
        signal: controller.signal,
      });

      const parsed = await safeParseApiResponse(response);
      if (!mountedRef.current) return;

      if (parsed.ok) {
        dispatch({ type: "SUBMIT_SUCCESS", requestId });
        const redirect = sanitizeRedirectPath(searchParams.get("redirect"), "/admin");
        router.push(redirect);
      } else {
        dispatch({
          type: "SUBMIT_ERROR",
          requestId,
          error:
            response.status === 503
              ? "Admin access is not configured. Set ADMIN_PASSWORD and ADMIN_SESSION_SECRET to enable login."
              : mapLoginHttpError(parsed.status, parsed.error),
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (isAbortError(error)) {
        dispatch({ type: "SUBMIT_ABORT", requestId });
      } else {
        dispatch({ type: "SUBMIT_ERROR", requestId, error: "An error occurred" });
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const isBusy = state.status === "submitting" || state.status === "redirecting";
  const errorMessage = state.status === "error" ? state.error : null;

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor="password" className="text-sm font-medium">
          Password
        </label>
        <input
          id="password"
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (state.status === "error") dispatch({ type: "CLEAR_ERROR" });
          }}
          className="mt-1 w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
          placeholder="Enter admin password"
          required
        />
      </div>

      {errorMessage && (
        <div className="flex items-center gap-2 text-sm text-red-600" role="alert">
          <AlertCircle className="h-4 w-4" />
          {errorMessage}
        </div>
      )}

      <Button type="submit" className="w-full" disabled={isBusy}>
        {isBusy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          "Login"
        )}
      </Button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <div className="container max-w-md py-16">
      <Card>
        <CardHeader className="text-center">
          <div className="flex justify-center mb-4">
            <div className="p-3 rounded-full bg-primary/10">
              <Lock className="h-6 w-6 text-primary" />
            </div>
          </div>
          <CardTitle>Admin Login</CardTitle>
          <CardDescription>
            Enter the admin password to access the dashboard.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Suspense fallback={<div className="text-center py-4">Loading...</div>}>
            <LoginForm />
          </Suspense>
        </CardContent>
      </Card>
    </div>
  );
}
