"use client";

import { Search, X } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState, useTransition } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

interface SearchInputProps {
  placeholder?: string;
  paramName?: string;
  className?: string;
}

export function SearchInput({
  placeholder = "Search...",
  paramName = "q",
  className,
}: SearchInputProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();

  const urlValue = searchParams.get(paramName) || "";
  const [draft, setDraft] = useState<{ baseUrlValue: string; value: string }>({
    baseUrlValue: urlValue,
    value: urlValue,
  });

  // Derive controlled input value cleanly without calling setState inside an effect
  const value = draft.baseUrlValue === urlValue ? draft.value : urlValue;

  const updateUrl = useCallback(
    (newValue: string) => {
      const normalized = newValue.trim();
      const current = (searchParams.get(paramName) || "").trim();
      // Only navigate when the query actually changed so mounting /claims?page=3
      // never resets pagination back to page 1.
      if (normalized === current) return;

      const params = new URLSearchParams(searchParams.toString());
      if (normalized) {
        params.set(paramName, normalized);
      } else {
        params.delete(paramName);
      }

      // Reset pagination when the search query changes
      params.delete("page");

      const queryString = params.toString();
      startTransition(() => {
        router.push(queryString ? `?${queryString}` : "?", { scroll: false });
      });
    },
    [router, searchParams, paramName]
  );

  // Debounce URL updates strictly when value diverges from URL
  useEffect(() => {
    if (value.trim() === urlValue.trim()) return;
    const timeoutId = setTimeout(() => {
      updateUrl(value);
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [value, urlValue, updateUrl]);

  const handleClear = () => {
    setDraft({ baseUrlValue: urlValue, value: "" });
    const params = new URLSearchParams(searchParams.toString());
    params.delete(paramName);
    params.delete("page");
    const queryString = params.toString();
    startTransition(() => {
      router.push(queryString ? `?${queryString}` : "?", { scroll: false });
    });
  };

  return (
    <div className={`relative ${className || ""}`}>
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="text"
        placeholder={placeholder}
        value={value}
        onChange={(e) => setDraft({ baseUrlValue: urlValue, value: e.target.value })}
        className="pl-9 pr-9"
      />
      {value && (
        <Button
          variant="ghost"
          size="icon"
          className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
          onClick={handleClear}
        >
          <X className="h-4 w-4" />
          <span className="sr-only">Clear search</span>
        </Button>
      )}
      {isPending && (
        <div className="absolute right-10 top-1/2 -translate-y-1/2">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        </div>
      )}
    </div>
  );
}
