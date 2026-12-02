import { useEffect, useRef, useState } from "react";

import { ApiError, checkAnswer, getReviewSession, getReviewSummary, gradeCard } from "../api/client";
import type { CheckResponse, ReviewSessionItem, ReviewSummary } from "../api/types";
import type { ReviewMode } from "../home/HomeView";

// One round is the whole day: every grade is saved at once, so leaving midway loses nothing.
export const ROUND_SIZE = 200;
// A card that is due again within minutes (Again, Hard on a learning step) is deferred until
// its srs_due_at passes (and at least MIN_REPEAT_GAP other cards were graded), or until the
// main queue runs out so the user never sits waiting on a timer.
const REPEAT_WITHIN_MS = 30 * 60 * 1000;
const MIN_REPEAT_GAP = 3;

interface DeferredItem {
  item: ReviewSessionItem;
  dueMs: number;
  readyAfterGraded: number;
}

export interface CheckedAnswer {
  typed: string;
  hintUsed: boolean;
  responseMs: number;
  result: CheckResponse;
}

export interface Round {
  number: number;
  // Session items; "Got it" on an intro inserts a typed copy of it.
  queue: ReviewSessionItem[];
  deferred: DeferredItem[];
  pos: number;
  // Typed questions in the round: each intro yields exactly one, so the denominator never grows.
  total: number;
  graded: number;
}

type StoredPhase = "loading" | "error" | "item" | "answer" | "roundEnd" | "done";
export type ReviewPhase = Exclude<StoredPhase, "item"> | "intro" | "question";

interface State {
  phase: StoredPhase;
  round: Round;
  answer: CheckedAnswer | null;
  summary: ReviewSummary | null;
  next: ReviewSessionItem[];
  error: unknown;
  busy: boolean;
}

function newRound(number: number, queue: ReviewSessionItem[]): Round {
  return { number, queue, deferred: [], pos: 0, total: queue.length, graded: 0 };
}

function pullDeferred(
  queue: ReviewSessionItem[],
  deferred: DeferredItem[],
  pos: number,
  graded: number,
  nowMs: number,
): { queue: ReviewSessionItem[]; deferred: DeferredItem[] } {
  if (deferred.length === 0) {
    return { queue, deferred };
  }
  const queueEmpty = pos >= queue.length;
  let pick = -1;
  for (let i = 0; i < deferred.length; i += 1) {
    const candidate = deferred[i];
    const ready = queueEmpty || (candidate.dueMs <= nowMs && graded >= candidate.readyAfterGraded);
    if (ready && (pick === -1 || candidate.dueMs < deferred[pick].dueMs)) {
      pick = i;
    }
  }
  if (pick === -1) {
    return { queue, deferred };
  }
  const nextQueue = [...queue];
  nextQueue.splice(pos, 0, deferred[pick].item);
  return { queue: nextQueue, deferred: deferred.filter((_, i) => i !== pick) };
}

export function useReviewSession(mode: ReviewMode) {
  const [state, setState] = useState<State>({
    phase: "loading",
    round: newRound(1, []),
    answer: null,
    summary: null,
    next: [],
    error: null,
    busy: false,
  });
  const shownAt = useRef(0);
  const item = state.round.queue[state.round.pos];

  // Every round boundary refreshes the summary too, so minutes and goal progress stay current.
  // An empty round means nothing is left today (limits may have been hit since the dashboard).
  async function fetchRound(onItems: (items: ReviewSessionItem[]) => Partial<State>): Promise<void> {
    setState((s) => ({ ...s, phase: "loading", busy: false }));
    // A capped session (Quick: 5 cards) keeps its size: every round, "Another round" too.
    const size = mode.capCards ?? ROUND_SIZE;
    try {
      const [items, summary] = await Promise.all([
        getReviewSession({ size, includeBacklog: mode.includeBacklog ?? false, onlyNew: mode.onlyNew ?? false }),
        getReviewSummary(),
      ]);
      setState((s) => ({
        ...s,
        summary,
        answer: null,
        ...(items.length === 0 ? { phase: "done" } : onItems(items)),
      }));
    } catch (error) {
      setState((s) => ({ ...s, phase: "error", error }));
    }
  }

  const loadRound = (number: number): Promise<void> =>
    fetchRound((items) => ({ phase: "item", round: newRound(number, items) }));

  useEffect(() => {
    void loadRound(1);
  }, []);

  useEffect(() => {
    if (state.phase === "item" && !item.intro) {
      shownAt.current = Date.now();
    }
  }, [state.phase, item]);

  function fail(error: unknown): void {
    setState((s) => ({ ...s, phase: "error", error, busy: false }));
  }

  function remember(): void {
    setState((s) => {
      const queue = [...s.round.queue];
      queue.splice(s.round.pos + 2, 0, { ...queue[s.round.pos], intro: false });
      return { ...s, round: { ...s.round, queue, pos: s.round.pos + 1 } };
    });
  }

  async function check(typed: string, hintUsed: boolean): Promise<void> {
    const responseMs = Date.now() - shownAt.current;
    setState((s) => ({ ...s, busy: true }));
    try {
      const result = await checkAnswer(item.card.id, {
        typed,
        prompt_kind: item.prompt.kind,
        prompt_index: item.prompt.index,
        hint_used: hintUsed,
      });
      setState((s) => ({ ...s, phase: "answer", answer: { typed, hintUsed, responseMs, result }, busy: false }));
    } catch (error) {
      fail(error);
    }
  }

  async function grade(rating: number, overridden = false): Promise<void> {
    const answer = state.answer;
    if (answer === null) {
      return;
    }
    setState((s) => ({ ...s, busy: true }));
    let dueAt: string;
    try {
      ({ srs_due_at: dueAt } = await gradeCard(item.card.id, {
        rating,
        auto_rating: answer.result.auto_rating,
        overridden,
        typed: answer.typed,
        prompt_kind: item.prompt.kind,
        prompt_index: item.prompt.index,
        verdict: answer.result.verdict,
        hint_used: answer.hintUsed,
        response_ms: answer.responseMs,
        // Echo the server string as-is: a Date round-trip would drop microseconds.
        expected_due_at: item.srs_due_at,
      }));
    } catch (error) {
      // 409: double tap or a stale round; the server already moved on, so take a fresh round.
      if (error instanceof ApiError && error.status === 409) {
        return loadRound(state.round.number);
      }
      return fail(error);
    }

    const nowMs = Date.now();
    const nextGraded = state.round.graded + 1;
    const capReached = nextGraded === mode.capCards;
    if (capReached) {
      return fetchRound((items) => ({ phase: "roundEnd", next: items }));
    }

    const { queue, pos, deferred } = state.round;
    const dueMs = new Date(dueAt).getTime();
    // Needs another card to come in between; the last card of a round waits for the next one.
    const hasMore = pos + 1 < queue.length || deferred.length > 0;
    const repeat = hasMore && dueMs - nowMs < REPEAT_WITHIN_MS;
    const updatedDeferred = repeat
      ? [
          ...deferred,
          {
            item: {
              ...item,
              intro: false,
              // The server moved the card on: echo its new due time or the next grade is a 409.
              srs_due_at: dueAt,
            },
            dueMs,
            readyAfterGraded: nextGraded + MIN_REPEAT_GAP,
          },
        ]
      : deferred;

    const nextPos = pos + 1;
    const pulled = pullDeferred(queue, updatedDeferred, nextPos, nextGraded, nowMs);
    if (nextPos >= pulled.queue.length) {
      return fetchRound((items) => ({ phase: "roundEnd", next: items }));
    }
    setState((s) => ({
      ...s,
      phase: "item",
      answer: null,
      busy: false,
      round: {
        ...s.round,
        queue: pulled.queue,
        deferred: pulled.deferred,
        pos: nextPos,
        total: repeat ? s.round.total + 1 : s.round.total,
        graded: nextGraded,
      },
    }));
  }

  // The card is already deleted on the server: drop its remaining queue entries and move on.
  async function removeCard(): Promise<void> {
    const { queue, deferred, pos, total, graded } = state.round;
    const kept = queue.filter((entry, i) => i < pos || entry.card.id !== item.card.id);
    const keptDeferred = deferred.filter((entry) => entry.item.card.id !== item.card.id);
    const pulled = pullDeferred(kept, keptDeferred, pos, graded, Date.now());
    const round = { ...state.round, queue: pulled.queue, deferred: pulled.deferred, total: total - 1 };
    if (pos >= pulled.queue.length) {
      setState((s) => ({ ...s, round }));
      return fetchRound((items) => ({ phase: "roundEnd", next: items }));
    }
    setState((s) => ({ ...s, phase: "item", answer: null, busy: false, round }));
  }

  function nextRound(): void {
    setState((s) => ({ ...s, phase: "item", round: newRound(s.round.number + 1, s.next), next: [] }));
  }

  const phase: ReviewPhase =
    state.phase === "item" ? (item.intro ? "intro" : "question") : state.phase;

  return {
    phase,
    item,
    round: state.round,
    answer: state.answer,
    summary: state.summary,
    error: state.error,
    busy: state.busy,
    remember,
    check,
    grade,
    removeCard,
    nextRound,
    retry: () => void loadRound(state.round.number),
  };
}
