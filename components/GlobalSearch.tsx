"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import {
  Search,
  X,
  FileText,
  Users,
  Clipboard,
  ArrowRight,
} from "lucide-react";

interface SearchResult {
  id: string;
  type: "report" | "client" | "inspection";
  title: string;
  description?: string;
  url: string;
  rank?: number;
  metadata?: Record<string, any>;
}

interface GlobalSearchProps {
  open?: boolean;
  onClose?: () => void;
}

export const GlobalSearch: React.FC<GlobalSearchProps> = ({
  open = false,
  onClose,
}) => {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(open);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  // Only the newest search may change what is shown.
  const latestSearch = useRef(0);

  // Listen for Cmd+K or Ctrl+K
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Focus input when opened
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 100);
    } else {
      // However it was closed, reopening starts from a blank search.
      latestSearch.current += 1;
      setQuery("");
      setResults([]);
      setLoading(false);
      setFailed(false);
    }
  }, [isOpen]);

  const handleClose = useCallback(() => {
    latestSearch.current += 1;
    setLoading(false);
    setFailed(false);
    setIsOpen(false);
    setQuery("");
    setResults([]);
    setSelectedIndex(0);
    onClose?.();
  }, [onClose]);

  // Close on escape
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen) {
        handleClose();
      }
    };

    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [isOpen, handleClose]);

  const performSearch = useCallback(async (searchQuery: string) => {
    const id = ++latestSearch.current;
    // Enter must never open a result from the previous query.
    setResults([]);
    setSelectedIndex(0);
    setFailed(false);
    if (searchQuery.trim().length < 2) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      // Wait for a pause in typing: searches are rate limited per person.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (id !== latestSearch.current) return;
      const response = await fetch(
        `/api/search?q=${encodeURIComponent(searchQuery)}&limit=12`,
      );
      const data = response.ok ? await response.json() : null;
      if (id !== latestSearch.current) return;
      if (data) {
        // Sort by rank and take top 12
        const sorted = [
          ...data.results.reports,
          ...data.results.clients,
          ...data.results.inspections,
        ]
          .sort((a, b) => (b.rank || 0) - (a.rank || 0))
          .slice(0, 12);
        setResults(sorted);
        setSelectedIndex(0);
      } else {
        setFailed(true);
      }
    } catch (error) {
      console.error("Search error:", error);
      if (id === latestSearch.current) setFailed(true);
    } finally {
      if (id === latestSearch.current) setLoading(false);
    }
  }, []);

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setQuery(value);
    performSearch(value);
  };

  const handleNavigate = (result: SearchResult) => {
    router.push(result.url);
    handleClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev < results.length - 1 ? prev + 1 : prev));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev > 0 ? prev - 1 : 0));
    } else if (e.key === "Enter" && results[selectedIndex]) {
      e.preventDefault();
      handleNavigate(results[selectedIndex]);
    }
  };

  const getIcon = (type: string) => {
    switch (type) {
      case "report":
        return <FileText size={16} className="text-blue-500" />;
      case "client":
        return <Users size={16} className="text-success" />;
      case "inspection":
        return <Clipboard size={16} className="text-purple-500" />;
      default:
        return <Search size={16} className="text-slate-500" />;
    }
  };

  if (!isOpen) {
    return (
      // Sized by the room it gets, not by the screen: the sync badge and the
      // sidebar decide that. Only this closed state is a container, because the
      // open dialog is position: fixed. (RA-9198)
      <div className="@container w-full min-w-11 max-w-md lg:max-w-xl">
        <button
          onClick={() => setIsOpen(true)}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm text-neutral-500 transition-colors hover:border-neutral-300 focus:outline-none focus:ring-2 focus:ring-brand-harbour-500/30 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:border-slate-600"
          aria-label="Open search"
        >
          <Search size={18} className="flex-shrink-0" />
          <span className="hidden flex-1 text-left @min-[6.5rem]:inline @min-[15rem]:hidden">Search</span>
          <span className="hidden flex-1 whitespace-nowrap text-left @min-[15rem]:inline">Search reports, clients...</span>
          <kbd className="hidden items-center gap-1 rounded border border-neutral-300 bg-neutral-100 px-1.5 py-0.5 text-xs font-medium text-neutral-600 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-400 @min-[18rem]:inline-flex">
            ⌘K
          </kbd>
        </button>
      </div>
    );
  }

  return (
    <>
      {/* Overlay */}
      <div
        className="fixed inset-0 bg-black/50 z-40 transition-opacity"
        onClick={handleClose}
      />

      {/* Modal */}
      <div className="fixed top-0 left-0 right-0 z-50 flex items-start justify-center pt-16">
        <div className="w-full max-w-2xl mx-4 bg-white rounded-lg shadow-xl overflow-hidden">
          {/* Search Input */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-slate-200">
            <Search size={20} className="text-slate-600 dark:text-slate-400" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              maxLength={100}
              onChange={handleQueryChange}
              onKeyDown={handleKeyDown}
              placeholder="Search reports, clients, inspections... (2+ characters)"
              className="flex-1 outline-none text-base"
            />
            <button
              onClick={handleClose}
              className="p-1 text-slate-600 dark:text-slate-400 hover:text-slate-600"
            >
              <X size={18} />
            </button>
          </div>

          {/* Results */}
          {query.trim().length >= 2 && (
            <div
              ref={resultsRef}
              className="max-h-96 overflow-y-auto divide-y divide-slate-200"
            >
              {loading ? (
                <div
                  role="status"
                  className="flex items-center justify-center py-12"
                >
                  <div
                    aria-hidden="true"
                    className="w-6 h-6 border-2 border-blue-200 border-t-blue-500 rounded-full animate-spin"
                  />
                  <span className="sr-only">Searching</span>
                </div>
              ) : results.length > 0 ? (
                results.map((result, index) => (
                  <button
                    key={`${result.type}-${result.id}`}
                    onClick={() => handleNavigate(result)}
                    className={`w-full px-4 py-3 text-left transition-colors ${
                      index === selectedIndex
                        ? "bg-blue-50"
                        : "hover:bg-slate-50"
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="mt-1">{getIcon(result.type)}</div>
                      <div className="flex-1 min-w-0">
                        <div className="font-medium text-sm text-slate-900">
                          {result.title}
                        </div>
                        {result.description && (
                          <div className="text-xs text-slate-600 mt-1 truncate">
                            {result.description}
                          </div>
                        )}
                      </div>
                      <ArrowRight
                        size={16}
                        className="text-slate-600 dark:text-slate-400 flex-shrink-0"
                      />
                    </div>
                  </button>
                ))
              ) : failed ? (
                <div
                  role="alert"
                  className="px-4 py-8 text-center text-slate-500 text-sm"
                >
                  Search didn't work. Wait a moment, then try again.
                </div>
              ) : (
                <div className="px-4 py-8 text-center text-slate-500 text-sm">
                  No results found for "{query}"
                </div>
              )}
            </div>
          )}

          {/* Help text */}
          {!query && (
            <div className="px-4 py-8 text-center text-slate-500 text-sm">
              <p>Enter a search query to get started</p>
            </div>
          )}

          {/* Footer */}
          <div className="px-4 py-2 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
            <div>
              <span className="inline-block bg-slate-200 px-2 py-1 rounded mr-2">
                ↑↓
              </span>
              Navigate
              <span className="inline-block bg-slate-200 px-2 py-1 rounded mx-2">
                ↵
              </span>
              Select
              <span className="inline-block bg-slate-200 px-2 py-1 rounded mx-2">
                esc
              </span>
              Close
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default GlobalSearch;
