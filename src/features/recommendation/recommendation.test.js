import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  API_ERROR_MESSAGES,
  apiErrorMessage,
  createApiError,
} from "../../shared/api/errorMessages.js";
import {
  activeBatch,
  prepareReadyBatch,
  recommendationItems,
  transitionBatch,
} from "./api.js";
import { watchIdleSwipeGuide } from "./idleSwipeGuide.js";
import { mapRecommendationItem } from "./mapRecommendationItem.js";
import {
  initialRecommendationFeedState,
  recommendationFeedReducer,
} from "./recommendationFeedState.js";
import {
  IMAGE_REFRESH_FALLBACK_MS,
  isHomePath,
  nextRecommendationImageRefreshAt,
} from "./recommendationRefresh.js";
import { wheelNavigationIntent } from "./wheelNavigation.js";

const recommendation = (id) => ({ id });

function swipeGuideHarness(t, visibilityState = "visible") {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = new EventTarget();
  page.visibilityState = visibilityState;
  const consumed = { current: false };
  const updates = [];
  const stop = watchIdleSwipeGuide({
    page,
    consumed,
    onVisible: (visible) => updates.push(visible),
  });
  t.after(stop);
  return {
    page,
    consumed,
    updates,
    stop,
    tick: (ms) => t.mock.timers.tick(ms),
    event: (name) => page.dispatchEvent(new Event(name)),
  };
}

test("스와이프 안내는 1.6초 뒤 한 번 나타나 2.8초 뒤 사라진다", (t) => {
  const guide = swipeGuideHarness(t);
  guide.tick(1599);
  assert.deepEqual(guide.updates, [false]);
  guide.event("pointermove");
  guide.tick(1599);
  assert.equal(guide.updates.at(-1), false);
  guide.tick(1);
  assert.equal(guide.updates.at(-1), true);
  guide.tick(2799);
  assert.equal(guide.updates.at(-1), true);
  guide.tick(1);
  assert.equal(guide.updates.at(-1), false);
  assert.equal(guide.consumed.current, true);
  guide.event("pointermove");
  guide.tick(10000);
  assert.equal(guide.updates.filter(Boolean).length, 1);
});

test("터치 중에는 안내를 표시하지 않고 표시된 안내를 터치하면 즉시 숨긴다", (t) => {
  const guide = swipeGuideHarness(t);
  guide.event("pointerdown");
  guide.tick(5000);
  assert.equal(guide.updates.includes(true), false);
  guide.event("pointerup");
  guide.tick(1600);
  assert.equal(guide.updates.at(-1), true);
  guide.event("pointerdown");
  assert.equal(guide.updates.at(-1), false);
  guide.event("pointerup");
  guide.tick(5000);
  assert.equal(guide.updates.filter(Boolean).length, 1);
});

test("백그라운드에서는 안내를 숨기고 돌아오면 대기 시간을 다시 센다", (t) => {
  const guide = swipeGuideHarness(t, "hidden");
  guide.tick(5000);
  assert.equal(guide.updates.includes(true), false);
  guide.page.visibilityState = "visible";
  guide.event("visibilitychange");
  guide.tick(1599);
  assert.equal(guide.updates.at(-1), false);
  guide.tick(1);
  assert.equal(guide.updates.at(-1), true);
  guide.page.visibilityState = "hidden";
  guide.event("visibilitychange");
  assert.equal(guide.updates.at(-1), false);
});

test("먼저 이동하면 안내를 표시하지 않고 정리할 때 타이머와 리스너를 해제한다", (t) => {
  const guide = swipeGuideHarness(t);
  guide.consumed.current = true;
  guide.tick(1600);
  assert.equal(guide.updates.includes(true), false);
  guide.consumed.current = false;
  guide.event("wheel");
  guide.stop();
  const count = guide.updates.length;
  guide.event("pointerup");
  guide.tick(10000);
  assert.equal(guide.updates.length, count);
});

test("지정한 회원을 제거해도 보고 있던 다른 카드를 유지한다", () => {
  const result = recommendationFeedReducer(
    {
      recommendations: [
        recommendation(11),
        recommendation(12),
        recommendation(13),
      ],
      currentIndex: 1,
      exhausted: false,
    },
    { type: "dismiss", userId: 11 },
  );
  assert.deepEqual(
    result.recommendations.map(({ id }) => id),
    [12, 13],
  );
  assert.equal(result.recommendations[result.currentIndex].id, 12);
});

test("이미 제거된 회원을 다시 제거해도 다음 카드를 유지한다", () => {
  const state = {
    recommendations: [recommendation(12)],
    currentIndex: 0,
    exhausted: false,
  };
  assert.equal(
    recommendationFeedReducer(state, { type: "dismiss", userId: 11 }),
    state,
  );
});

test("휠을 아래로 돌리면 다음 카드로 가고 위로 돌리면 이전 카드로 간다", () => {
  assert.equal(wheelNavigationIntent(120), "next");
  assert.equal(wheelNavigationIntent(-120), "previous");
  assert.equal(wheelNavigationIntent(0), null);
});

test("마지막 추천을 제거하면 목록 끝에 머무른다", () => {
  const state = {
    recommendations: [
      recommendation("A"),
      recommendation("B"),
      recommendation("C"),
    ],
    currentIndex: 2,
    exhausted: false,
  };

  const result = recommendationFeedReducer(state, { type: "dismiss" });

  assert.deepEqual(
    result.recommendations.map(({ id }) => id),
    ["A", "B"],
  );
  assert.equal(result.currentIndex, 2);
  assert.equal(result.recommendations[result.currentIndex], undefined);
  assert.equal(result.exhausted, true);
});

test("중간 추천을 제거하면 다음 카드가 표시된다", () => {
  const state = {
    recommendations: [
      recommendation("A"),
      recommendation("B"),
      recommendation("C"),
    ],
    currentIndex: 1,
    exhausted: false,
  };

  const result = recommendationFeedReducer(state, { type: "dismiss" });

  assert.deepEqual(
    result.recommendations.map(({ id }) => id),
    ["A", "C"],
  );
  assert.equal(result.currentIndex, 1);
  assert.equal(result.recommendations[result.currentIndex].id, "C");
  assert.equal(result.exhausted, false);
});

test("유일한 추천을 제거하면 목록을 소진 상태로 표시한다", () => {
  const state = {
    recommendations: [recommendation("A")],
    currentIndex: 0,
    exhausted: false,
  };

  const result = recommendationFeedReducer(state, { type: "dismiss" });

  assert.deepEqual(result.recommendations, []);
  assert.equal(result.currentIndex, 0);
  assert.equal(result.exhausted, true);
});

test("추천 목록을 교체하면 소진 상태와 카드 위치를 초기화한다", () => {
  const result = recommendationFeedReducer(
    { ...initialRecommendationFeedState, exhausted: true },
    { type: "replace", items: [recommendation("A")] },
  );

  assert.equal(result.currentIndex, 0);
  assert.equal(result.exhausted, false);
  assert.equal(result.recommendations[0].id, "A");
});

test("추천을 재조회해도 보고 있던 회원을 유지한다", () => {
  const result = recommendationFeedReducer(
    {
      recommendations: [
        recommendation("A"),
        recommendation("B"),
        recommendation("C"),
      ],
      currentIndex: 2,
      exhausted: false,
    },
    {
      type: "revalidate",
      items: [recommendation("C"), recommendation("B"), recommendation("A")],
    },
  );

  assert.equal(result.currentIndex, 0);
  assert.equal(result.recommendations[result.currentIndex].id, "C");
});

test("재조회 결과에 현재 회원이 없으면 가장 가까운 카드 위치를 사용한다", () => {
  const result = recommendationFeedReducer(
    {
      recommendations: [
        recommendation("A"),
        recommendation("B"),
        recommendation("C"),
      ],
      currentIndex: 2,
      exhausted: false,
    },
    {
      type: "revalidate",
      items: [recommendation("A"), recommendation("B")],
    },
  );

  assert.equal(result.currentIndex, 1);
  assert.equal(result.recommendations[result.currentIndex].id, "B");
});

test("추천 이미지의 만료 정보를 유지한다", () => {
  const receivedAt = Date.parse("2026-10-05T12:00:00Z");
  const recommendation = mapRecommendationItem(
    {
      candidate: {
        userId: 21,
        images: [
          {
            fileId: 701,
            displayOrder: 1,
            imageUrl: "https://example.com/701",
            expiresAt: "2026-10-05T12:05:00Z",
          },
        ],
      },
    },
    receivedAt,
  );

  assert.deepEqual(recommendation.images, [
    {
      fileId: 701,
      displayOrder: 1,
      imageUrl: "https://example.com/701",
      expiresAt: "2026-10-05T12:05:00Z",
      receivedAt,
    },
  ]);
  assert.deepEqual(recommendation.photos, ["https://example.com/701"]);
});

test("추천 카드는 출처를 추정하지 않고 후보 정보를 사용한다", () => {
  const item = mapRecommendationItem({
    source: "AI_SIMULATION_REQUEST",
    requestorUserId: 99,
    candidate: {
      userId: 21,
      nickname: "지수",
      images: [{ imageUrl: "https://example.com/21.png", displayOrder: 0 }],
    },
  });

  assert.equal(item.id, 21);
  assert.equal(item.nickname, "지수");
  assert.equal(Object.hasOwn(item, "source"), false);
  assert.equal(Object.hasOwn(item, "requestorUserId"), false);
});

test("이미지 만료 30초 전에 갱신을 예약한다", () => {
  const receivedAt = Date.parse("2026-10-05T12:00:00Z");
  const refreshAt = nextRecommendationImageRefreshAt([
    {
      images: [
        {
          imageUrl: "https://example.com/701",
          expiresAt: "2026-10-05T12:05:00Z",
          receivedAt,
        },
      ],
    },
  ]);

  assert.equal(refreshAt, Date.parse("2026-10-05T12:04:30Z"));
});

test("만료 정보가 유효하지 않으면 4분 뒤 갱신한다", () => {
  const receivedAt = Date.parse("2026-10-05T12:00:00Z");
  const refreshAt = nextRecommendationImageRefreshAt([
    {
      images: [
        {
          imageUrl: "https://example.com/701",
          expiresAt: "invalid",
          receivedAt,
        },
      ],
    },
  ]);

  assert.equal(refreshAt, receivedAt + IMAGE_REFRESH_FALLBACK_MS);
});

test("홈에 해당하는 경로를 일관되게 판별한다", () => {
  assert.equal(isHomePath("/"), true);
  assert.equal(isHomePath("/home"), true);
  assert.equal(isHomePath("/likes"), false);
  assert.equal(isHomePath("/profiles/21"), false);
});

const hookSource = readFileSync(
  new URL("./useRecommendationFeed.js", import.meta.url),
  "utf8",
)
  .replace(/^import[\s\S]*?;\r?\n/gm, "")
  .replace(
    "export function useRecommendationFeed",
    "function useRecommendationFeed",
  );
const createFeedHook = new Function(
  "hooks",
  "API_ERROR_MESSAGES",
  "apiErrorMessage",
  "recommendationApi",
  "mapRecommendationItem",
  "initialRecommendationFeedState",
  "recommendationFeedReducer",
  "IMAGE_REFRESH_FALLBACK_MS",
  "nextRecommendationImageRefreshAt",
  "window",
  "document",
  `const { useCallback, useEffect, useRef, useState } = hooks;
  ${hookSource}
  return useRecommendationFeed;`,
);

function feedHarness(api, { runEffects = false } = {}) {
  const slots = [];
  let cursor = 0;
  let pendingEffects = [];
  const sameDependencies = (previous, next) =>
    previous?.length === next?.length &&
    next.every((value, index) => Object.is(previous[index], value));

  const stateSlot = (initial) => {
    const index = cursor++;
    if (!(index in slots))
      slots[index] = typeof initial === "function" ? initial() : initial;
    return [
      slots[index],
      (value) => {
        slots[index] =
          typeof value === "function" ? value(slots[index]) : value;
      },
    ];
  };
  const eventTarget = {
    addEventListener() {},
    removeEventListener() {},
  };
  const invokeFeed = createFeedHook(
    {
      useCallback(callback, dependencies) {
        const index = cursor++;
        if (!sameDependencies(slots[index]?.dependencies, dependencies))
          slots[index] = { callback, dependencies };
        return slots[index].callback;
      },
      useEffect(callback, dependencies) {
        const index = cursor++;
        if (
          !runEffects ||
          sameDependencies(slots[index]?.dependencies, dependencies)
        )
          return;
        pendingEffects.push(() => {
          slots[index]?.cleanup?.();
          slots[index] = { dependencies, cleanup: callback() };
        });
      },
      useRef: (initial) => stateSlot(() => ({ current: initial }))[0],
      useState: stateSlot,
    },
    API_ERROR_MESSAGES,
    apiErrorMessage,
    api,
    mapRecommendationItem,
    initialRecommendationFeedState,
    recommendationFeedReducer,
    IMAGE_REFRESH_FALLBACK_MS,
    nextRecommendationImageRefreshAt,
    { ...eventTarget, setTimeout, clearTimeout },
    eventTarget,
  );
  return {
    render(isHome = true) {
      cursor = 0;
      pendingEffects = [];
      const view = invokeFeed({ enabled: true, isHome });
      for (const effect of pendingEffects) effect();
      return view;
    },
    async settle(isHome = true) {
      for (let turn = 0; turn < 4; turn += 1) {
        this.render(isHome);
        await new Promise(setImmediate);
      }
      return this.render(isHome);
    },
    advance() {
      const { advance, batchId, recommendations, currentIndex } = this.render();
      advance(batchId, recommendations[currentIndex]?.id);
    },
  };
}

const feedPage = (ids, next = null, remainingCount = next ? 80 : 0) => ({
  items: ids.map((userId) => ({ candidate: { userId } })),
  pageInfo: {
    hasNext: Boolean(next),
    nextCursor: next === true ? "next-page" : next,
    remainingCount,
  },
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

test("패스 성공까지 현재 카드를 유지하고 성공하면 다음 회원을 표시한다", async () => {
  const pending = deferred();
  const requests = [];
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: async () => feedPage([11, 12]),
    saveRecommendationPass: (userId) => {
      requests.push(userId);
      return pending.promise;
    },
  });
  await harness.render().load();
  const passing = harness.render().pass(11);
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [11, 12],
  );
  pending.resolve({ targetUserId: 11, permanent: true });
  assert.equal(await passing, true);
  const feed = harness.render();
  assert.deepEqual(requests, [11]);
  assert.deepEqual(
    feed.recommendations.map(({ id }) => id),
    [12],
  );
  assert.equal(feed.recommendations[feed.currentIndex].id, 12);
});

test("패스가 실패하면 카드를 유지하고 다시 시도할 수 있다", async () => {
  let requests = 0;
  const failure = createApiError({ status: 500 });
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: async () => feedPage([11, 12]),
    saveRecommendationPass: async () => {
      requests++;
      if (requests === 1) throw failure;
      return { targetUserId: 11, permanent: true };
    },
  });
  await harness.render().load();
  await assert.rejects(harness.render().pass(11), (error) => error === failure);
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [11, 12],
  );
  assert.equal(await harness.render().pass(11), true);
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [12],
  );
  assert.equal(requests, 2);
});

test("다른 카드로 이동한 뒤에도 패스 요청 대상만 제거한다", async () => {
  const pending = deferred();
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: async () => feedPage([11, 12, 13]),
    saveRecommendationPass: () => pending.promise,
  });
  await harness.render().load();
  const passing = harness.render().pass(11);
  harness.advance();
  pending.resolve({ targetUserId: 11, permanent: true });
  await passing;
  const feed = harness.render();
  assert.deepEqual(
    feed.recommendations.map(({ id }) => id),
    [12, 13],
  );
  assert.equal(feed.recommendations[feed.currentIndex].id, 12);
});

test("늦은 재조회 응답으로 패스한 회원이 다시 표시되지 않는다", async () => {
  let reads = 0;
  const pending = deferred();
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: () =>
      ++reads === 1 ? feedPage([11, 12]) : pending.promise,
    saveRecommendationPass: async () => ({
      targetUserId: 11,
      permanent: true,
    }),
  });
  await harness.render().load();
  const revalidating = harness.render().revalidate();
  await Promise.resolve();
  await harness.render().pass(11);
  pending.resolve(feedPage([11, 12]));
  await revalidating;
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [12],
  );
});

test("패스 전에 요청한 페이지가 패스한 회원을 다시 추가하지 않는다", async () => {
  const pending = deferred();
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: (_, cursor) =>
      cursor ? pending.promise : feedPage([11], true),
    saveRecommendationPass: async () => ({
      targetUserId: 11,
      permanent: true,
    }),
  });
  await harness.render().load();
  const loading = harness.render().loadMore();
  await harness.render().pass(11);
  pending.resolve(feedPage([11, 12]));
  await loading;
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [12],
  );
});

test("선호 조건 저장 후 기존 추천을 비우고 새 배치의 첫 카드에서 시작한다", async () => {
  let batchId = 1;
  const pending = deferred();
  const api = {
    activeBatch: async () => ({ batchId }),
    recommendationItems: async (id) =>
      id === 1 ? feedPage([11, 12]) : pending.promise,
  };
  const harness = feedHarness(api);
  await harness.render().load();
  harness.advance();
  assert.equal(harness.render().currentIndex, 1);
  batchId = 2;

  const loading = harness.render().reloadAfterPreferences();
  assert.equal(harness.render().status, "loading");
  assert.deepEqual(harness.render().recommendations, []);
  assert.equal(harness.render().hasNext, false);
  pending.resolve(feedPage([21, 12]));
  await loading;

  const feed = harness.render();
  assert.deepEqual(
    feed.recommendations.map(({ id }) => id),
    [21, 12],
  );
  assert.equal(feed.currentIndex, 0);
  assert.equal(feed.status, "ready");
});

test("선호 조건 저장 후 후보가 없으면 추천을 비우고 별도 생성을 요청하지 않는다", async () => {
  let batchId = 1;
  let itemRequests = 0;
  const harness = feedHarness({
    activeBatch: async () => ({ batchId }),
    recommendationItems: async () => {
      itemRequests++;
      return feedPage([11], true);
    },
  });
  await harness.render().load();
  batchId = null;
  await harness.render().reloadAfterPreferences();

  const feed = harness.render();
  assert.deepEqual(feed.recommendations, []);
  assert.equal(feed.currentIndex, 0);
  assert.equal(feed.hasNext, false);
  assert.equal(feed.status, "ready");
  assert.equal(itemRequests, 1);
});

test("홈 복귀 시 ACTIVE가 없으면 기존 추천을 비운다", async () => {
  let batchId = 1;
  const harness = feedHarness({
    activeBatch: async () => ({ batchId }),
    recommendationItems: async () => feedPage([11], true),
  });
  await harness.render().load();
  batchId = null;

  assert.equal(await harness.render().revalidate(), true);
  assert.deepEqual(harness.render().recommendations, []);
  assert.equal(harness.render().hasNext, false);
});

test("선호 조건 저장 전에 시작한 재조회가 새 추천을 덮어쓰지 않는다", async () => {
  let batchId = 1;
  let itemRequests = 0;
  const pending = deferred();
  const harness = feedHarness({
    activeBatch: async () => ({ batchId }),
    recommendationItems: async (id) => {
      itemRequests++;
      if (id === 2) return feedPage([21]);
      if (itemRequests === 1) return feedPage([11]);
      return pending.promise;
    },
  });
  await harness.render().load();
  const oldRevalidation = harness.render().revalidate();
  await Promise.resolve();
  batchId = 2;
  await harness.render().reloadAfterPreferences();
  pending.resolve(feedPage([11]));

  assert.equal(await oldRevalidation, false);
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [21],
  );
});

test("이전 배치의 페이지 응답이 새 카드 목록이나 요청 상태를 바꾸지 않는다", async () => {
  let batchId = 1;
  const oldPage = deferred();
  const newPage = deferred();
  let newPageRequests = 0;
  const harness = feedHarness({
    activeBatch: async () => ({ batchId }),
    recommendationItems: async (id, cursor) => {
      if (!cursor) return feedPage([id === 1 ? 11 : 21], true);
      if (id === 1) return oldPage.promise;
      newPageRequests++;
      return newPage.promise;
    },
  });
  await harness.render().load();
  const oldLoading = harness.render().loadMore();
  batchId = 2;
  await harness.render().reloadAfterPreferences();
  const newLoading = harness.render().loadMore();
  oldPage.resolve(feedPage([12]));
  assert.equal(await oldLoading, false);
  const duplicateNewLoading = harness.render().loadMore();
  assert.equal(duplicateNewLoading, newLoading);
  assert.equal(newPageRequests, 1);
  newPage.resolve(feedPage([22]));
  assert.equal(await newLoading, true);
  assert.equal(await duplicateNewLoading, true);
  assert.deepEqual(
    harness.render().recommendations.map(({ id }) => id),
    [21, 22],
  );
});

test("선호 조건 저장 후 추천 조회가 실패하면 추천 재시도 오류를 표시한다", async () => {
  const harness = feedHarness({
    activeBatch: async () => {
      throw createApiError({ status: 503 });
    },
  });
  await harness.render().reloadAfterPreferences();
  assert.equal(harness.render().status, "ready");
  assert.notEqual(harness.render().error, "");
  assert.deepEqual(harness.render().recommendations, []);
});

test("ACTIVE에 후보가 없으면 한 번 요청하고 아이템을 조회하지 않는다", async () => {
  let activeRequests = 0;
  const harness = feedHarness({
    activeBatch: async () => {
      activeRequests += 1;
      return null;
    },
    recommendationItems: () => assert.fail("No ACTIVE to read"),
  });
  assert.equal(await harness.render().load(), true);
  assert.equal(activeRequests, 1);
  assert.equal(harness.render().batchId, null);
  assert.deepEqual(harness.render().recommendations, []);
});

test("서버 잔여 수가 기준에 도달하면 READY를 준비하면서 페이지 조회를 이어간다", async () => {
  const pendingReady = deferred();
  const reads = [];
  let readyRequests = 0;
  const harness = feedHarness(
    {
      activeBatch: async () => ({ batchId: 1 }),
      prepareReadyBatch: () => {
        readyRequests += 1;
        return pendingReady.promise;
      },
      recommendationItems: async (id, cursor) => {
        reads.push([id, cursor]);
        if (cursor == null) return feedPage([11, 12, 13], 20, 61);
        if (cursor === 20) return feedPage([14, 15, 16], 40, 60);
        return feedPage([17]);
      },
    },
    { runEffects: true },
  );

  await harness.settle();
  assert.equal(readyRequests, 0);
  harness.advance();
  await harness.settle();
  assert.equal(readyRequests, 1);
  assert.deepEqual(reads, [
    [1, undefined],
    [1, 20],
  ]);
  for (let step = 0; step < 3; step += 1) harness.advance();
  await harness.settle();
  assert.deepEqual(reads, [
    [1, undefined],
    [1, 20],
    [1, 40],
  ]);
  pendingReady.resolve({ batchId: 2 });
  await harness.settle();
  assert.equal(readyRequests, 1);
  assert.deepEqual(reads.at(-1), [1, 40]);
});

test("마지막 스와이프는 READY를 기다리지 않고 전환하며 다시 추천된 회원도 표시한다", async () => {
  const pendingReady = deferred();
  const pendingTransition = deferred();
  const transitions = [];
  const reads = [];
  const harness = feedHarness(
    {
      activeBatch: async () => ({ batchId: 1 }),
      prepareReadyBatch: () => pendingReady.promise,
      transitionBatch: (id) => {
        transitions.push(id);
        return pendingTransition.promise;
      },
      recommendationItems: async (id, cursor) => {
        reads.push([id, cursor]);
        return id === 1 ? feedPage([11, 12]) : feedPage([11], 20, 80);
      },
    },
    { runEffects: true },
  );
  await harness.settle();
  harness.advance();
  harness.advance();
  const transitioning = await harness.settle();
  assert.equal(transitioning.transitioning, true);
  assert.deepEqual(transitions, [1]);
  const duplicate = harness.render().requestNextBatch();
  pendingTransition.resolve({ batchId: 8 });
  await duplicate;
  pendingReady.resolve({ batchId: 2 });

  // A different tab may have chosen an ACTIVE other than the previous READY.
  const feed = harness.render(false);
  assert.equal(feed.batchId, 8);
  assert.equal(feed.currentIndex, 0);
  assert.deepEqual(
    feed.recommendations.map(({ id }) => id),
    [11],
  );
  assert.deepEqual(reads, [
    [1, undefined],
    [8, undefined],
  ]);
  assert.deepEqual(transitions, [1]);
});

for (const [action, label] of [
  ["pass", "패스"],
  ["like", "좋아요"],
]) {
  test(`마지막 카드에서 ${label}가 성공하면 다음 배치로 전환한다`, async () => {
    const transitions = [];
    const harness = feedHarness(
      {
        activeBatch: async () => ({ batchId: 1 }),
        prepareReadyBatch: async () => null,
        transitionBatch: async (id) => {
          transitions.push(id);
          return { batchId: 2 };
        },
        recommendationItems: async (id) =>
          id === 1 ? feedPage([11, 12]) : feedPage([21]),
        saveRecommendationPass: async () => ({ permanent: true }),
      },
      { runEffects: true },
    );

    await harness.settle();
    harness.advance();
    const feed = harness.render();
    if (action === "pass") await feed.pass(12);
    else feed.dismiss(12, feed.batchId);
    const nextFeed = await harness.settle();
    assert.deepEqual(transitions, [1]);
    assert.deepEqual(
      nextFeed.recommendations.map(({ id }) => id),
      [21],
    );
  });
}

test("소진 후 전환이 204이면 빈 화면을 유지하고 사용자가 다시 시도할 때 전환을 요청한다", async () => {
  const transitions = [];
  const reads = [];
  const harness = feedHarness(
    {
      activeBatch: async () => ({ batchId: 1 }),
      prepareReadyBatch: async () => null,
      transitionBatch: async (id) => {
        transitions.push(id);
        return null;
      },
      recommendationItems: async (id) => {
        reads.push(id);
        return feedPage([11]);
      },
    },
    { runEffects: true },
  );
  await harness.settle();
  harness.advance();
  const exhausted = await harness.settle();
  assert.deepEqual(transitions, [1]);
  assert.equal(exhausted.batchId, 1);
  assert.equal(exhausted.recommendations[exhausted.currentIndex], undefined);

  await harness.settle(false);
  const returned = await harness.settle();
  assert.equal(returned.recommendations[returned.currentIndex], undefined);
  assert.deepEqual(reads, [1]);
  assert.deepEqual(transitions, [1]);

  assert.equal(await returned.requestNextBatch(), "unavailable");
  assert.deepEqual(transitions, [1, 1]);
});

test("첫 카드에서 수동 전환이 가능하고 204이면 현재 페이지를 유지한다", async () => {
  const transitions = [];
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    transitionBatch: async (id) => {
      transitions.push(id);
      return null;
    },
    recommendationItems: async () => feedPage([11, 12, 13], 20),
  });
  await harness.render().load();
  harness.advance();
  await harness.render().requestNextBatch();
  assert.deepEqual(transitions, []);
  harness.render().retreat(1, 12);
  assert.equal(await harness.render().requestNextBatch(), "unavailable");
  const feed = harness.render();
  assert.equal(feed.recommendations[feed.currentIndex].id, 11);
  assert.equal(feed.hasNext, true);
  assert.deepEqual(transitions, [1]);
});

test("빈 페이지의 다음 커서를 따르고 조회 실패 시 전환 없이 같은 페이지를 재시도한다", async () => {
  let readsAt40 = 0;
  const reads = [];
  const harness = feedHarness(
    {
      activeBatch: async () => ({ batchId: 1 }),
      prepareReadyBatch: async () => null,
      transitionBatch: () => assert.fail("Unread pages must be kept"),
      recommendationItems: async (id, cursor) => {
        reads.push([id, cursor]);
        if (cursor == null) return feedPage([11], 20);
        if (cursor === 20) return feedPage([], 40);
        readsAt40 += 1;
        if (readsAt40 === 1) throw createApiError({ status: 503 });
        return feedPage([41]);
      },
    },
    { runEffects: true },
  );
  const failed = await harness.settle();
  assert.notEqual(failed.error, "");
  assert.equal(failed.hasNext, true);
  assert.deepEqual(reads, [
    [1, undefined],
    [1, 20],
    [1, 40],
  ]);
  harness.advance();
  await harness.render().retry();
  const feed = await harness.settle();
  assert.equal(feed.recommendations[feed.currentIndex].id, 41);
  assert.deepEqual(reads.at(-1), [1, 40]);
});

test("전환 성공 후 첫 페이지 조회에 실패하면 그 조회만 다시 시도한다", async () => {
  let activeRequests = 0;
  const transitions = [];
  const reads = [];
  const harness = feedHarness({
    activeBatch: async () => {
      activeRequests += 1;
      return { batchId: 1 };
    },
    transitionBatch: async (id) => {
      transitions.push(id);
      return { batchId: 3 };
    },
    recommendationItems: async (id, cursor) => {
      reads.push([id, cursor]);
      if (reads.length === 2) throw createApiError({ status: 503 });
      return feedPage([id * 10]);
    },
  });
  await harness.render().load();
  await harness.render().requestNextBatch();
  assert.equal(harness.render().batchId, 3);
  assert.notEqual(harness.render().error, "");
  await harness.render().retry();
  assert.equal(harness.render().recommendations[0].id, 30);
  assert.equal(activeRequests, 1);
  assert.deepEqual(transitions, [1]);
  assert.deepEqual(reads, [
    [1, undefined],
    [3, undefined],
    [3, undefined],
  ]);
});

const unavailableBatch = () =>
  createApiError({ status: 404 }, { errorCode: "RESOURCE_NOT_AVAILABLE" });

for (const [failedRequest, label] of [
  ["page", "페이지 조회"],
  ["ready", "READY 준비"],
  ["transition", "배치 전환"],
]) {
  test(`${label}에서 이전 배치의 404를 받으면 ACTIVE를 다시 확인한다`, async () => {
    const reads = [];
    let activeRequests = 0;
    const harness = feedHarness(
      {
        activeBatch: async () => ({ batchId: ++activeRequests }),
        prepareReadyBatch: async () => {
          if (failedRequest === "ready") throw unavailableBatch();
          return null;
        },
        transitionBatch: async () => {
          if (failedRequest === "transition") throw unavailableBatch();
          return null;
        },
        recommendationItems: async (id, cursor) => {
          reads.push([id, cursor]);
          if (id === 1 && failedRequest === "page" && cursor) {
            throw unavailableBatch();
          }
          const next = id === 1 && failedRequest === "page" ? 20 : null;
          const remainingCount = failedRequest === "ready" && id === 1 ? 0 : 80;
          return feedPage([id * 10], next, remainingCount);
        },
      },
      { runEffects: true },
    );

    await harness.settle();
    if (failedRequest === "transition")
      await harness.render().requestNextBatch();
    const feed = await harness.settle();
    assert.equal(feed.batchId, 2);
    assert.deepEqual(reads.at(-1), [2, undefined]);
    assert.deepEqual(
      feed.recommendations.map(({ id }) => id),
      [20],
    );
  });
}

test("배치 요청의 메서드와 아이템 조회 커서가 백엔드 계약과 일치한다", async (t) => {
  const requests = [];
  const responses = [
    Response.json({ data: { batchId: 30 } }),
    new Response(null, { status: 204 }),
    Response.json({ data: { batchId: 31 } }, { status: 201 }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
    Response.json({ data: { batchId: 31 } }),
    Response.json({ data: feedPage([11], 20) }),
    Response.json({ data: feedPage([12]) }),
  ];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    requests.push([options.method, path, options.body]);
    return responses.shift();
  });

  assert.deepEqual(await activeBatch(), { batchId: 30 });
  assert.equal(await activeBatch(), null);
  assert.deepEqual(await prepareReadyBatch(), { batchId: 31 });
  assert.equal(await prepareReadyBatch(), null);
  assert.equal(await transitionBatch(30), null);
  assert.deepEqual(await transitionBatch(30), { batchId: 31 });
  const first = await recommendationItems(31);
  await recommendationItems(31, first.pageInfo.nextCursor);
  const path = "/api/v1/recommendation-batches";
  assert.deepEqual(requests, [
    ["POST", `${path}/active`, undefined],
    ["POST", `${path}/active`, undefined],
    ["POST", `${path}/ready`, undefined],
    ["POST", `${path}/ready`, undefined],
    ["POST", `${path}/30/transition`, undefined],
    ["POST", `${path}/30/transition`, undefined],
    ["GET", `${path}/31/items`, undefined],
    ["GET", `${path}/31/items?cursor=20`, undefined],
  ]);
});

test("홈 재조회 시 같은 ACTIVE의 위치를 유지하고 새 ID에서는 첫 카드로 이동한다", async () => {
  let batchId = 1;
  const harness = feedHarness({
    activeBatch: async () => ({ batchId }),
    recommendationItems: async () => feedPage([11, 12, 13]),
  });
  await harness.render().load();
  harness.advance();
  await harness.render().revalidate();
  assert.equal(harness.render().currentIndex, 1);

  batchId = 2;
  await harness.render().revalidate();
  const feed = harness.render();
  assert.equal(feed.currentIndex, 0);
  assert.equal(feed.batchId, 2);
  feed.advance(1, 11);
  assert.equal(harness.render().currentIndex, 0);
});

test("응답에 다음 커서가 없으면 공통 오류를 표시하고 같은 배치의 첫 페이지를 재시도한다", async () => {
  const itemRequests = [];
  const harness = feedHarness({
    activeBatch: async () => ({ batchId: 1 }),
    recommendationItems: async (batchId, cursor) => {
      itemRequests.push([batchId, cursor]);
      const page = feedPage([11]);
      if (itemRequests.length === 1) page.pageInfo.hasNext = true;
      return page;
    },
  });

  await harness.render().load();
  assert.equal(
    harness.render().error,
    API_ERROR_MESSAGES.INVALID_RECOMMENDATION_CURSOR,
  );
  await harness.render().retry();
  assert.equal(harness.render().error, "");
  assert.deepEqual(itemRequests, [
    [1, undefined],
    [1, undefined],
  ]);
  assert.equal(harness.render().recommendations[0].id, 11);
});
