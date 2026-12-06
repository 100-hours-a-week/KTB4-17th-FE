import { useCallback, useEffect, useRef, useState } from "react";
import {
  API_ERROR_MESSAGES,
  apiErrorMessage,
} from "../../shared/api/errorMessages.js";
import * as recommendationApi from "./api.js";
import { mapRecommendationItem } from "./mapRecommendationItem.js";
import {
  initialRecommendationFeedState,
  recommendationFeedReducer,
} from "./recommendationFeedState.js";
import {
  IMAGE_REFRESH_FALLBACK_MS,
  nextRecommendationImageRefreshAt,
} from "./recommendationRefresh.js";

const READY_REMAINING_COUNT = 60;
const {
  RECOMMENDATION_FEED_LOAD_FAILED,
  RECOMMENDATION_BATCH_TRANSITION_FAILED,
} = API_ERROR_MESSAGES;

const emptyView = {
  feed: initialRecommendationFeedState,
  pageInfo: null,
  pageCount: 0,
  batchId: null,
};

function batchScope(id = null) {
  return {
    id,
    dismissedUsers: new Set(),
    pageRequest: null,
    readyStatus: "idle",
    autoTransitionAttempted: false,
  };
}

function isUnavailable(error) {
  return error?.status === 404 && error?.code === "RESOURCE_NOT_AVAILABLE";
}

async function requestPage(batchId, cursor) {
  const result = await recommendationApi.recommendationItems(batchId, cursor);
  const receivedAt = Date.now();
  const { pageInfo } = result;
  if (
    pageInfo.hasNext &&
    (pageInfo.nextCursor == null || pageInfo.nextCursor === cursor)
  ) {
    const code = "INVALID_RECOMMENDATION_CURSOR";
    throw Object.assign(new Error(code), { code });
  }
  return {
    items: result.items
      .map((item) => mapRecommendationItem(item, receivedAt))
      .filter(Boolean),
    pageInfo,
  };
}

function eligibleItems(items, batch, existingItems = []) {
  const ids = new Set(existingItems.map((item) => item.id));
  return items.filter((item) => {
    if (ids.has(item.id) || batch.dismissedUsers.has(item.id)) return false;
    ids.add(item.id);
    return true;
  });
}

export function useRecommendationFeed({ enabled, isHome }) {
  const [view, setView] = useState(emptyView);
  const [status, setStatus] = useState("idle");
  const [failure, setFailure] = useState(null);
  const [transitioning, setTransitioning] = useState(false);
  const [revalidationRetryAt, setRevalidationRetryAt] = useState(null);
  const viewRef = useRef(emptyView);
  const batchRef = useRef(batchScope());
  const syncRequestRef = useRef(null);
  const transitionRequestRef = useRef(null);
  const enabledRef = useRef(enabled);
  const wasHomeRef = useRef(isHome);
  enabledRef.current = enabled;

  // User actions and request completions can occur before React renders again.
  const updateView = useCallback((update) => {
    const next = update(viewRef.current);
    viewRef.current = next;
    setView(next);
  }, []);

  const selectBatch = useCallback(
    (id = null) => {
      const batch = batchScope(id);
      batchRef.current = batch;
      updateView(() => ({ ...emptyView, batchId: id }));
      setRevalidationRetryAt(null);
      return batch;
    },
    [updateView],
  );

  const isCurrentBatch = useCallback(
    (batch) => enabledRef.current && batchRef.current === batch,
    [],
  );

  const dispatch = useCallback(
    (action) =>
      updateView((current) => ({
        ...current,
        feed: recommendationFeedReducer(current.feed, action),
      })),
    [updateView],
  );

  const readPage = useCallback(
    async (batch, previousPage = null) => {
      const result = await requestPage(batch.id, previousPage?.nextCursor);
      if (!isCurrentBatch(batch) || viewRef.current.pageInfo !== previousPage) {
        return false;
      }

      updateView((current) => ({
        ...current,
        feed: recommendationFeedReducer(current.feed, {
          type: previousPage ? "append" : "replace",
          items: eligibleItems(
            result.items,
            batch,
            previousPage ? current.feed.recommendations : [],
          ),
        }),
        pageInfo: result.pageInfo,
        pageCount: current.pageCount + 1,
      }));
      setRevalidationRetryAt(null);
      return true;
    },
    [isCurrentBatch, updateView],
  );

  const revalidatePages = useCallback(
    async (batch, snapshot, isCurrentRequest) => {
      const items = [];
      let pageInfo = null;
      let pageCount = 0;
      while (pageCount < snapshot.pageCount) {
        const result = await requestPage(batch.id, pageInfo?.nextCursor);
        if (!isCurrentRequest() || !isCurrentBatch(batch)) return;
        items.push(...result.items);
        pageInfo = result.pageInfo;
        pageCount += 1;
        if (!pageInfo.hasNext) break;
      }

      // An older refresh must not overwrite a page appended in the meantime.
      const currentView = viewRef.current;
      if (currentView.feed.exhausted) return;
      if (batch.pageRequest || currentView.pageInfo !== snapshot.pageInfo) {
        setRevalidationRetryAt(Date.now() + IMAGE_REFRESH_FALLBACK_MS);
        return;
      }

      updateView((current) => ({
        ...current,
        feed: recommendationFeedReducer(current.feed, {
          type: "revalidate",
          items: eligibleItems(items, batch),
        }),
        pageInfo,
        pageCount,
      }));
      setRevalidationRetryAt(null);
    },
    [isCurrentBatch, updateView],
  );

  const loadActive = useCallback(
    ({ reset = false, refresh = false, retryFirstPage = false } = {}) => {
      if (!enabledRef.current) return Promise.resolve(false);
      if (syncRequestRef.current && !reset)
        return syncRequestRef.current.promise;

      if (reset) selectBatch();
      const request = {};
      syncRequestRef.current = request;
      const isCurrentRequest = () =>
        enabledRef.current && syncRequestRef.current === request;

      if (!viewRef.current.pageInfo) setStatus("loading");
      if (!refresh || reset) setFailure(null);

      request.promise = (async () => {
        let stage = "active";
        try {
          // Another tab can replace the ACTIVE between the POST and the GET.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            stage = "active";
            const batchId =
              attempt === 0 && retryFirstPage
                ? batchRef.current.id
                : (await recommendationApi.activeBatch())?.batchId;
            if (!isCurrentRequest()) return false;
            if (batchId == null) {
              selectBatch();
              setFailure(null);
              return true;
            }

            const batch =
              batchRef.current.id === batchId
                ? batchRef.current
                : selectBatch(batchId);
            const snapshot = viewRef.current;
            stage = "page";
            try {
              if (!snapshot.pageInfo) {
                await readPage(batch);
                if (isCurrentRequest()) setFailure(null);
              } else if (refresh && !snapshot.feed.exhausted) {
                await revalidatePages(batch, snapshot, isCurrentRequest);
              }
              return isCurrentRequest();
            } catch (error) {
              if (!isCurrentRequest()) return false;
              if (!isUnavailable(error) || attempt > 0) throw error;
              selectBatch();
              setStatus("loading");
            }
          }
        } catch (error) {
          if (isCurrentRequest()) {
            if (refresh && viewRef.current.pageInfo) {
              setRevalidationRetryAt(Date.now() + IMAGE_REFRESH_FALLBACK_MS);
            } else {
              setFailure({
                stage,
                message: apiErrorMessage(
                  error,
                  RECOMMENDATION_FEED_LOAD_FAILED,
                ),
              });
            }
          }
        } finally {
          if (isCurrentRequest()) {
            syncRequestRef.current = null;
            setStatus("ready");
          }
        }
        return false;
      })();
      return request.promise;
    },
    [readPage, revalidatePages, selectBatch],
  );

  const loadMore = useCallback(() => {
    const batch = batchRef.current;
    const { pageInfo } = viewRef.current;
    if (batch.id == null || !pageInfo?.hasNext || transitionRequestRef.current)
      return Promise.resolve(false);
    if (batch.pageRequest) return batch.pageRequest;

    setFailure((current) => (current?.stage === "page" ? null : current));
    batch.pageRequest = readPage(batch, pageInfo)
      .catch((error) => {
        if (!isCurrentBatch(batch) || transitionRequestRef.current)
          return false;
        if (isUnavailable(error)) return loadActive({ reset: true });
        setFailure({
          stage: "page",
          message: apiErrorMessage(
            error,
            RECOMMENDATION_FEED_LOAD_FAILED,
          ),
        });
        return false;
      })
      .finally(() => {
        batch.pageRequest = null;
      });
    return batch.pageRequest;
  }, [isCurrentBatch, loadActive, readPage]);

  const prepareNextBatch = useCallback(
    async (batch) => {
      if (batch.readyStatus !== "idle" || transitionRequestRef.current) return;
      batch.readyStatus = "preparing";
      try {
        const ready = await recommendationApi.prepareReadyBatch();
        if (isCurrentBatch(batch)) {
          batch.readyStatus = ready?.batchId != null ? "ready" : "unavailable";
        }
      } catch (error) {
        if (!isCurrentBatch(batch)) return;
        batch.readyStatus = "unavailable";
        if (isUnavailable(error) && !transitionRequestRef.current) {
          await loadActive({ reset: true });
        }
      }
    },
    [isCurrentBatch, loadActive],
  );

  const requestNextBatch = useCallback(
    ({ automatic = false } = {}) => {
      if (transitionRequestRef.current)
        return transitionRequestRef.current.promise;
      if (!enabledRef.current) return Promise.resolve(null);

      const batch = batchRef.current;
      const { feed, pageInfo } = viewRef.current;
      const currentPerson = feed.recommendations[feed.currentIndex];
      if (batch.id == null) return loadActive();
      if (!pageInfo) return loadActive({ retryFirstPage: true });
      if (!automatic && currentPerson && feed.currentIndex > 0)
        return Promise.resolve(null);
      if (!automatic && !currentPerson && pageInfo.hasNext) return loadMore();
      if (automatic) {
        if (
          !feed.exhausted ||
          pageInfo.hasNext ||
          batch.autoTransitionAttempted
        )
          return Promise.resolve(null);
        batch.autoTransitionAttempted = true;
      }

      // Suspend a background refresh while the server may change the ACTIVE ID.
      syncRequestRef.current = null;
      const request = {};
      transitionRequestRef.current = request;
      const isCurrentRequest = () =>
        enabledRef.current && transitionRequestRef.current === request;
      setTransitioning(true);
      setFailure((current) =>
        current?.stage === "transition" ? null : current,
      );

      request.promise = (async () => {
        let stage = "transition";
        try {
          const result = await recommendationApi.transitionBatch(batch.id);
          if (!isCurrentRequest()) return null;
          if (result == null) return "unavailable";

          const activeBatch = selectBatch(result.batchId);
          setFailure(null);
          stage = "page";
          await readPage(activeBatch);
          return null;
        } catch (error) {
          if (!isCurrentRequest()) return null;
          if (isUnavailable(error)) {
            await loadActive({ reset: true });
            return null;
          }
          const message = apiErrorMessage(
            error,
            stage === "transition"
              ? RECOMMENDATION_BATCH_TRANSITION_FAILED
              : RECOMMENDATION_FEED_LOAD_FAILED,
          );
          if (stage === "transition" && currentPerson) return { message };
          setFailure({ stage, message });
          return null;
        } finally {
          if (isCurrentRequest()) {
            transitionRequestRef.current = null;
            setTransitioning(false);
          }
        }
      })();
      return request.promise;
    },
    [loadActive, loadMore, readPage, selectBatch],
  );

  const retry = useCallback(() => {
    if (failure?.stage === "transition") return requestNextBatch();
    if (failure?.stage === "page" && batchRef.current.id != null) {
      return viewRef.current.pageInfo
        ? loadMore()
        : loadActive({ retryFirstPage: true });
    }
    return loadActive();
  }, [failure, loadActive, loadMore, requestNextBatch]);

  const reloadAfterPreferences = useCallback(() => {
    transitionRequestRef.current = null;
    setTransitioning(false);
    return loadActive({ reset: true });
  }, [loadActive]);

  const revalidate = useCallback(() => {
    if (transitionRequestRef.current)
      return transitionRequestRef.current.promise;
    return loadActive({ refresh: true });
  }, [loadActive]);

  useEffect(() => {
    if (!enabled) {
      selectBatch();
      setFailure(null);
      setStatus("idle");
      setTransitioning(false);
      return undefined;
    }
    if (batchRef.current.id == null && viewRef.current.batchId != null)
      selectBatch();
    void loadActive();
    return () => {
      syncRequestRef.current = null;
      transitionRequestRef.current = null;
      batchRef.current = batchScope();
    };
  }, [enabled, loadActive, selectBatch]);

  useEffect(() => {
    const wasHome = wasHomeRef.current;
    wasHomeRef.current = isHome;
    if (enabled && isHome && !wasHome && status === "ready") void revalidate();
  }, [enabled, isHome, revalidate, status]);

  const { feed, pageInfo } = view;
  const { recommendations, currentIndex, exhausted } = feed;
  const hasNext = Boolean(pageInfo?.hasNext);
  const activeOnHome =
    enabled && isHome && status === "ready" && !transitioning;
  const waitingToTransition =
    activeOnHome &&
    pageInfo != null &&
    exhausted &&
    !hasNext &&
    !batchRef.current.autoTransitionAttempted;

  useEffect(() => {
    if (
      activeOnHome &&
      pageInfo &&
      Number.isInteger(pageInfo.remainingCount) &&
      pageInfo.remainingCount <= READY_REMAINING_COUNT
    ) {
      void prepareNextBatch(batchRef.current);
    }
  }, [activeOnHome, pageInfo, prepareNextBatch]);

  useEffect(() => {
    if (
      activeOnHome &&
      pageInfo?.hasNext &&
      !failure &&
      recommendations.length - currentIndex <= 2
    ) {
      void loadMore();
    }
  }, [
    activeOnHome,
    currentIndex,
    failure,
    loadMore,
    pageInfo,
    recommendations.length,
  ]);

  useEffect(() => {
    if (activeOnHome && pageInfo && exhausted && !hasNext) {
      void requestNextBatch({ automatic: true });
    }
  }, [activeOnHome, exhausted, hasNext, pageInfo, requestNextBatch]);

  useEffect(() => {
    if (!activeOnHome || exhausted) return undefined;
    const refreshAt = nextRecommendationImageRefreshAt(recommendations);
    if (refreshAt == null) return undefined;
    const scheduledAt = Math.max(refreshAt, revalidationRetryAt || 0);
    const timer = window.setTimeout(
      () => void revalidate(),
      Math.max(scheduledAt - Date.now(), 0),
    );
    return () => window.clearTimeout(timer);
  }, [
    activeOnHome,
    exhausted,
    recommendations,
    revalidate,
    revalidationRetryAt,
  ]);

  useEffect(() => {
    if (!activeOnHome) return undefined;
    const refreshIfExpired = () => {
      if (
        document.visibilityState !== "visible" ||
        viewRef.current.feed.exhausted
      )
        return;
      const refreshAt = nextRecommendationImageRefreshAt(
        viewRef.current.feed.recommendations,
      );
      const retryAt = revalidationRetryAt || 0;
      if (refreshAt != null && refreshAt <= Date.now() && retryAt <= Date.now())
        void revalidate();
    };
    const handlePageShow = (event) => {
      if (event.persisted) void revalidate();
    };
    document.addEventListener("visibilitychange", refreshIfExpired);
    window.addEventListener("focus", refreshIfExpired);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfExpired);
      window.removeEventListener("focus", refreshIfExpired);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [activeOnHome, revalidate, revalidationRetryAt]);

  const move = useCallback(
    (type, batchId, userId) => {
      const { feed, batchId: currentBatchId } = viewRef.current;
      if (
        transitionRequestRef.current ||
        currentBatchId !== batchId ||
        feed.recommendations[feed.currentIndex]?.id !== userId
      )
        return;
      dispatch({ type });
    },
    [dispatch],
  );
  const advance = useCallback(
    (batchId, userId) => move("advance", batchId, userId),
    [move],
  );
  const retreat = useCallback(
    (batchId, userId) => move("retreat", batchId, userId),
    [move],
  );

  const dismiss = useCallback(
    (userId, batchId) => {
      const batch = batchRef.current;
      if (!enabledRef.current || batch.id !== batchId) return;
      batch.dismissedUsers.add(userId);
      dispatch({ type: "dismiss", userId });
    },
    [dispatch],
  );

  const pass = useCallback(
    async (userId) => {
      const batch = batchRef.current;
      await recommendationApi.saveRecommendationPass(userId);
      if (!isCurrentBatch(batch)) return false;
      dismiss(userId, batch.id);
      return true;
    },
    [dismiss, isCurrentBatch],
  );

  return {
    batchId: view.batchId,
    recommendations,
    currentIndex,
    hasNext,
    status,
    error: failure?.message ?? "",
    transitioning: transitioning || waitingToTransition,
    load: loadActive,
    retry,
    reloadAfterPreferences,
    loadMore,
    requestNextBatch,
    revalidate,
    advance,
    retreat,
    dismiss,
    pass,
  };
}
