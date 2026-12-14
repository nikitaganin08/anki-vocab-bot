import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, checkAnswer, checkSentence, deleteCard, getReviewSession, getReviewSummary, gradeCard, transcribeSentence, translateTyped } from "../api/client";
import type { Card, CheckResponse, ReviewSessionItem, ReviewSummary } from "../api/types";
import type { ReviewMode } from "../home/HomeView";
import { formatInterval } from "./GradeGrid";
import { ReviewView } from "./ReviewView";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getReviewSession: vi.fn(),
    getReviewSummary: vi.fn(),
    checkAnswer: vi.fn(),
    gradeCard: vi.fn(),
    deleteCard: vi.fn(),
    checkSentence: vi.fn(),
    transcribeSentence: vi.fn(),
    translateTyped: vi.fn(),
  };
});

const mockedSession = vi.mocked(getReviewSession);
const mockedSummary = vi.mocked(getReviewSummary);
const mockedCheck = vi.mocked(checkAnswer);
const mockedGrade = vi.mocked(gradeCard);
const mockedDelete = vi.mocked(deleteCard);
const mockedSentence = vi.mocked(checkSentence);
const mockedTranscribe = vi.mocked(transcribeSentence);
const mockedTranslate = vi.mocked(translateTyped);

function card(id: number, word: string): Card {
  return {
    id,
    source_text: word,
    source_language: "en",
    entry_type: "word",
    part_of_speech: null,
    canonical_text: word,
    canonical_text_normalized: word,
    transcription: "/ɡɪv/",
    translation_variants: ["давать", "дарить"],
    word_family: [{ word: "giver", part_of_speech: "noun", translation: "даритель" }],
    explanation: "To hand something to someone.",
    examples: ["She gave me a book.", "Give it back."],
    chunks: [{ text: `${word} up`, target: word, translation: "сдаться" }],
    frequency: 8,
    frequency_note: null,
    is_learning: true,
    srs_state: null,
    srs_due_at: null,
    llm_model: "test-model",
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
  };
}

function item(
  id: number,
  word: string,
  masked: string,
  overrides: Partial<ReviewSessionItem> = {},
): ReviewSessionItem {
  return {
    card: card(id, word),
    intro: false,
    prompt: {
      kind: "chunk",
      index: 0,
      masked,
      hint_translation: "сдаться",
    },
    srs_due_at: "2026-10-17T08:00:00.123456Z",
    ...overrides,
  };
}

function summary(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
  return {
    done_today: 0,
    due_today: 8,
    new_today: 2,
    est_minutes: 5,
    backlog: 0,
    new_extra: 0,
    due_all: 8,
    retention_30d: 0.9,
    hard_share_30d: null,
    again_share_30d: null,
    learned_total: 10,
    learned_delta_7d: 1,
    streak_days: 0,
    best_streak_days: 0,
    heatmap: Array.from({ length: 98 }, () => 0),
    heatmap_goal_met: Array.from({ length: 98 }, () => false),
    heatmap_speaking: Array.from({ length: 98 }, () => false),
    forecast_tomorrow: 14,
    forecast_week_avg: 9,
    days_away: 0,
    ...overrides,
  };
}

function checked(overrides: Partial<CheckResponse> = {}): CheckResponse {
  return {
    verdict: "correct",
    expected: "give",
    auto_rating: 3,
    intervals: { "1": 30, "2": 360, "3": 600, "4": 345600 },
    ...overrides,
  };
}

// The ["settings"] cache is seeded, as the app has it by the time a card shows.
function renderReview(mode: ReviewMode = {}, ttsEnabled = false): ReturnType<typeof vi.fn> {
  const onExit = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(["settings"], { tts_enabled: ttsEnabled });
  render(
    <QueryClientProvider client={queryClient}>
      <ReviewView mode={mode} onExit={onExit} />
    </QueryClientProvider>,
  );
  return onExit;
}

// Clicks that start a request: act flushes the mocked response and the resulting state.
async function press(element: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(element);
  });
}

async function answer(typed: string): Promise<void> {
  fireEvent.change(await screen.findByRole("textbox", { name: "Answer" }), {
    target: { value: typed },
  });
  await press(screen.getByRole("button", { name: "Check" }));
}

async function grade(label: RegExp): Promise<void> {
  await press(await screen.findByRole("button", { name: label }));
}

function dueIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

describe("ReviewView", () => {
  beforeEach(() => {
    mockedSession.mockReset();
    mockedSummary.mockReset().mockResolvedValue(summary());
    mockedCheck.mockReset().mockResolvedValue(checked());
    mockedTranslate.mockReset().mockResolvedValue(null);
    mockedGrade.mockReset().mockResolvedValue({ srs_due_at: dueIn(24 * 60), srs_state: "review" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("intro then typed question later in round", async () => {
    mockedSession.mockResolvedValue([
      item(1, "give", "___ up", { intro: true, srs_due_at: null }),
      item(2, "take", "___ off"),
      item(3, "make", "___ sense"),
    ]);
    renderReview();

    expect(await screen.findByText("New word")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "give" })).toBeInTheDocument();
    expect(screen.getByText("давать, дарить")).toBeInTheDocument();
    expect(screen.getByText("To hand something to someone.")).toBeInTheDocument();
    expect(screen.getByText("give up")).toBeInTheDocument();
    expect(screen.getByText("She gave me a book.")).toBeInTheDocument();
    expect(screen.getByText("giver", { selector: "strong" }).closest("li")).toHaveTextContent(
      "giver (noun) — даритель",
    );
    expect(screen.getByText("Forms")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const remembered = screen.getByRole("button", { name: "Got it" });
    expect(remembered).toHaveClass("primary-button");
    fireEvent.click(remembered);

    expect(await screen.findByText("___ off")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 1 of 3")).toBeInTheDocument();
    await answer("take");
    await grade(/^Good/);

    // The intro card comes back as a typed question two positions after its intro.
    expect(await screen.findByText("___ up")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 2 of 3")).toBeInTheDocument();
    await answer("give");
    await grade(/^Good/);
    expect(mockedGrade).toHaveBeenLastCalledWith(1, expect.objectContaining({ expected_due_at: null }));

    expect(await screen.findByText("___ sense")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 3 of 3")).toBeInTheDocument();
  });

  it("check shows diff and highlights auto rating", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1 }));
    renderReview();

    expect(await screen.findByText("сдаться")).toBeInTheDocument();
    expect(screen.getByText("~5 min")).toBeInTheDocument();
    await answer("gve");

    expect(await screen.findByText("Wrong")).toHaveClass("verdict-bad");
    expect(screen.getByText("gve")).toHaveClass("verdict-typed");
    expect(screen.getByText("gve").tagName).toBe("S");
    // The sentence that was asked, gap filled in, the right word marked.
    expect(screen.getByText("give", { selector: "mark" })).toHaveClass("verdict-hl-bad");
    expect(mockedCheck).toHaveBeenCalledWith(1, {
      typed: "gve",
      prompt_kind: "chunk",
      prompt_index: 0,
      hint_used: false,
    });

    const again = screen.getByRole("button", { name: /^Again/ });
    expect(again).toHaveClass("primary-button");
    expect(again).toHaveTextContent("<1m");
    expect(screen.getByRole("button", { name: /^Hard/ })).toHaveClass("secondary-button");
    expect(screen.getByRole("button", { name: /^Good/ })).toHaveTextContent("10m");
    expect(screen.getByRole("button", { name: /^Easy/ })).toHaveTextContent("4d");
    expect(screen.getByText("Usage")).toBeInTheDocument();
    expect(screen.getByText("To hand something to someone.")).toBeInTheDocument();
  });

  it("grade advances to next card", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up"), item(2, "take", "___ off")]);
    renderReview();

    await answer("give");
    expect(await screen.findByText("Correct")).toHaveClass("verdict-ok");
    expect(document.querySelector(".review-typed")).toBeNull();
    expect(screen.queryByRole("button", { name: "My answer was right" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Good/ })).toHaveClass("primary-button");
    await grade(/^Good/);

    expect(mockedGrade).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        rating: 3,
        auto_rating: 3,
        overridden: false,
        typed: "give",
        prompt_kind: "chunk",
        prompt_index: 0,
        verdict: "correct",
        hint_used: false,
      }),
    );
    expect(await screen.findByText("___ off")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 2 of 2")).toBeInTheDocument();
  });

  it("sends srs_due_at verbatim", async () => {
    const dueAt = "2026-10-17T08:00:00.123456+00:00";
    mockedSession.mockResolvedValue([item(1, "give", "___ up", { srs_due_at: dueAt })]);
    renderReview();

    await answer("give");
    await grade(/^Easy/);

    const body = mockedGrade.mock.calls[0][1];
    expect(body.expected_due_at).toBe(dueAt);
    expect(body.rating).toBe(4);
    expect(body.response_ms).toBeGreaterThanOrEqual(0);
  });

  it("refetches session on 409", async () => {
    mockedSession
      .mockResolvedValueOnce([item(1, "give", "___ up"), item(2, "take", "___ off")])
      .mockResolvedValueOnce([item(2, "take", "___ off")]);
    mockedGrade.mockRejectedValueOnce(new ApiError("card 1 was already graded", 409));
    renderReview({ includeBacklog: true });

    await answer("give");
    await grade(/^Good/);

    expect(await screen.findByText("___ off")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 1 of 1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockedSession).toHaveBeenCalledTimes(2);
    expect(mockedSession).toHaveBeenLastCalledWith({ size: 200, includeBacklog: true, onlyNew: false });
  });

  it("empty session shows done screen", async () => {
    mockedSession.mockResolvedValue([]);
    const onExit = renderReview();

    expect(await screen.findByRole("heading", { name: "Done for today" })).toBeInTheDocument();
    expect(screen.getByText("Tomorrow ~14 cards")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveClass("primary-button");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(close);
    expect(onExit).toHaveBeenCalled();
  });

  it("round end shows progress to goal", async () => {
    mockedSession
      .mockResolvedValueOnce([item(1, "give", "___ up")])
      .mockResolvedValueOnce([item(2, "take", "___ off")]);
    mockedSummary
      .mockResolvedValueOnce(summary())
      .mockResolvedValueOnce(summary({ done_today: 12, due_today: 6, new_today: 2, est_minutes: 4 }));
    const onExit = renderReview();

    await answer("give");
    await grade(/^Good/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
    expect(screen.getByText("Today 12 of 20")).toBeInTheDocument();
    const progress = screen.getByRole("progressbar");
    expect(progress).toHaveAttribute("value", "12");
    expect(progress).toHaveAttribute("max", "20");
    expect(screen.getByText("~4 min left")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done for today" })).toHaveClass("secondary-button");
    expect(mockedSession).toHaveBeenLastCalledWith({ size: 200, includeBacklog: false, onlyNew: false });

    fireEvent.click(screen.getByRole("button", { name: "Another round" }));
    expect(await screen.findByText("___ off")).toBeInTheDocument();
    expect(screen.getByText("Round 2 · 1 of 1")).toBeInTheDocument();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("round end counts distinct cards: an Again does not add to done", async () => {
    mockedSession
      .mockResolvedValueOnce([item(1, "give", "___ up"), item(2, "take", "___ off")])
      .mockResolvedValueOnce([item(2, "take", "___ off")]);
    // Two answers were graded, but the Again card is due again, so only one card is done.
    const heatmap = Array.from({ length: 98 }, (_, i) => (i === 97 ? 2 : 0));
    mockedSummary
      .mockResolvedValueOnce(summary())
      .mockResolvedValueOnce(summary({ heatmap, done_today: 1, due_today: 1, new_today: 0 }));
    renderReview();

    await answer("give");
    await grade(/^Good/);
    await answer("tke");
    await grade(/^Again/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
    expect(screen.getByText("Today 1 of 2")).toBeInTheDocument();
    const progress = screen.getByRole("progressbar");
    expect(progress).toHaveAttribute("value", "1");
    expect(progress).toHaveAttribute("max", "2");
  });

  it("stops after capCards graded cards", async () => {
    mockedSession
      .mockResolvedValueOnce([item(1, "give", "___ up"), item(2, "take", "___ off")])
      .mockResolvedValueOnce([item(2, "take", "___ off")]);
    const onExit = renderReview({ capCards: 1 });

    await answer("give");
    await grade(/^Good/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done for today" }));
    expect(onExit).toHaveBeenCalled();
  });

  it("every round of a capped session keeps the cap", async () => {
    mockedSession
      .mockResolvedValueOnce([item(1, "give", "___ up"), item(2, "take", "___ off")])
      .mockResolvedValueOnce([item(3, "make", "___ sense"), item(4, "keep", "___ calm")])
      .mockResolvedValueOnce([item(5, "turn", "___ down")]);
    renderReview({ capCards: 2 });

    expect(await screen.findByText("Round 1 · 1 of 2")).toBeInTheDocument();
    expect(mockedSession).toHaveBeenLastCalledWith({ size: 2, includeBacklog: false, onlyNew: false });
    await answer("give");
    await grade(/^Good/);
    await answer("take");
    await grade(/^Good/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
    expect(mockedSession).toHaveBeenLastCalledWith({ size: 2, includeBacklog: false, onlyNew: false });
    fireEvent.click(screen.getByRole("button", { name: "Another round" }));
    expect(await screen.findByText("Round 2 · 1 of 2")).toBeInTheDocument();
    await answer("make");
    await grade(/^Good/);
    await answer("keep");
    await grade(/^Good/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
    expect(mockedSession).toHaveBeenLastCalledWith({ size: 2, includeBacklog: false, onlyNew: false });
  });

  it("a wrong word shows what it means, a typo does not", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up"), item(2, "take", "___ off")]);
    mockedCheck
      .mockResolvedValueOnce(checked({ verdict: "wrong", auto_rating: 1 }))
      .mockResolvedValueOnce(checked({ verdict: "typo", expected: "take" }));
    mockedTranslate.mockResolvedValue("уступать");
    renderReview();

    await answer("Yield");
    expect(await screen.findByText("— уступать")).toBeInTheDocument();
    expect(mockedTranslate).toHaveBeenCalledWith("yield");
    await press(await screen.findByRole("button", { name: /^Again/ }));

    await answer("tak");
    await screen.findByText("Typo");
    expect(mockedTranslate).toHaveBeenCalledTimes(1);
  });

  it("a wrong answer can still be graded Good by hand", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1 }));
    renderReview();

    await answer("giv");
    expect(screen.queryByRole("button", { name: "My answer was right" })).not.toBeInTheDocument();
    await press(await screen.findByRole("button", { name: /^Good/ }));

    expect(mockedGrade).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ rating: 3, auto_rating: 1, verdict: "wrong" }),
    );
  });

  it("the back side keeps the example and the word family, but no delete", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    renderReview();

    await answer("give");

    expect(await screen.findByText("Correct")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete word" })).not.toBeInTheDocument();
    expect(screen.getByText("She gave me a book.")).toBeInTheDocument();
    expect(screen.getByText("giver", { selector: "strong" }).closest("li")).toHaveTextContent(
      "giver (noun) — даритель",
    );
    expect(screen.getByText("Forms")).toBeInTheDocument();
  });

  it("deleting a new word at the intro drops its typed question", async () => {
    mockedSession.mockResolvedValue([item(1, "cosmetics", "___ up", { intro: true })]);
    mockedDelete.mockResolvedValue(undefined);
    renderReview();

    await press(await screen.findByRole("button", { name: "Delete word" }));
    await press(await screen.findByRole("button", { name: "Delete card" }));

    expect(mockedDelete).toHaveBeenCalledWith(1);
    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
  });

  it("the next new word opens without a confirm dialog", async () => {
    mockedSession.mockResolvedValue([
      item(1, "cosmetics", "___ up", { intro: true }),
      item(2, "give", "___ up", { intro: true }),
    ]);
    mockedDelete.mockResolvedValue(undefined);
    renderReview();

    await press(await screen.findByRole("button", { name: "Delete word" }));
    await press(await screen.findByRole("button", { name: "Delete card" }));

    expect(await screen.findByRole("heading", { name: "give" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("the explanation is always shown, with the word hidden inside it", async () => {
    const genuine = item(1, "genuine", "___ article");
    genuine.card.explanation = "Something that is genuine is real. Genuinely true.";
    mockedSession.mockResolvedValue([genuine]);
    renderReview();

    expect(await screen.findByText("Something that is ___ is real. ___ true.")).toBeInTheDocument();
  });

  it("a deferred card waits for its due time and returns at the end of the queue if still not due", async () => {
    const words = ["a1", "b2", "c3", "d4", "e5"];
    mockedSession.mockResolvedValue(words.map((word, i) => item(i + 1, word, `${word} ___`)));
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1, expected: "x" }));
    renderReview();

    await answer("nope");
    mockedGrade.mockResolvedValueOnce({ srs_due_at: dueIn(10), srs_state: "relearning" });
    await grade(/^Again/);
    // All remaining cards run first because 10 minutes have not passed yet.
    for (const word of ["b2", "c3", "d4", "e5"]) {
      expect(await screen.findByText(`${word} ___`)).toBeInTheDocument();
      await answer("nope");
      await grade(/^Good/);
    }
    // Once the main queue ends, a1 comes back without waiting on the timer.
    expect(await screen.findByText("a1 ___")).toBeInTheDocument();
    expect(screen.getByText("Round 1 · 6 of 6")).toBeInTheDocument();

    // The repeat echoes the new due time, not the one from the session.
    const dueAfterAgain = mockedGrade.mock.results[0] && (await mockedGrade.mock.results[0].value).srs_due_at;
    await answer("nope");
    await grade(/^Good/);
    expect(mockedGrade).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ expected_due_at: dueAfterAgain }),
    );
  });

  it("a due deferred card still waits at least three other cards, then returns before the rest", async () => {
    let now = Date.parse("2026-10-17T10:00:00Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const words = ["a1", "b2", "c3", "d4", "e5"];
      mockedSession.mockResolvedValue(words.map((word, i) => item(i + 1, word, `${word} ___`)));
      mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1, expected: "x" }));
      renderReview();

      await answer("nope");
      mockedGrade.mockResolvedValueOnce({ srs_due_at: dueIn(1), srs_state: "learning" });
      await grade(/^Again/);

      // Even if 2 minutes pass on b2, a1 still waits for c3 and d4 (min gap of 3 cards).
      now += 2 * 60_000;
      for (const word of ["b2", "c3", "d4"]) {
        expect(await screen.findByText(`${word} ___`)).toBeInTheDocument();
        await answer("nope");
        await grade(/^Good/);
      }
      expect(await screen.findByText("a1 ___")).toBeInTheDocument();
      expect(screen.getByText("Round 1 · 5 of 6")).toBeInTheDocument();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("deferred cards come back in earliest-due order", async () => {
    const words = ["a1", "b2", "c3"];
    mockedSession.mockResolvedValue(words.map((word, i) => item(i + 1, word, `${word} ___`)));
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1, expected: "x" }));
    renderReview();

    // a1 is due in 10m, b2 is due in 1m.
    await answer("nope");
    mockedGrade.mockResolvedValueOnce({ srs_due_at: dueIn(10), srs_state: "relearning" });
    await grade(/^Again/);

    expect(await screen.findByText("b2 ___")).toBeInTheDocument();
    await answer("nope");
    mockedGrade.mockResolvedValueOnce({ srs_due_at: dueIn(1), srs_state: "learning" });
    await grade(/^Again/);

    expect(await screen.findByText("c3 ___")).toBeInTheDocument();
    await answer("nope");
    await grade(/^Good/);

    // b2 (1m) comes before a1 (10m).
    expect(await screen.findByText("b2 ___")).toBeInTheDocument();
    await answer("nope");
    await grade(/^Good/);
    expect(await screen.findByText("a1 ___")).toBeInTheDocument();
  });

  it("the last card of a round is not repeated inside it", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1 }));
    mockedGrade.mockResolvedValue({ srs_due_at: dueIn(1), srs_state: "learning" });
    renderReview();

    await answer("giv");
    await grade(/^Again/);

    expect(await screen.findByRole("heading", { name: "✓ Round complete" })).toBeInTheDocument();
  });

  it("writing a sentence gets feedback and digits typed in the box are not grades", async () => {
    mockedSession.mockResolvedValue([item(7, "give", "___ up")]);
    mockedSentence.mockResolvedValue({ ok: false, corrected: "He gave up in 2020.", issues: [{ wrong: "give", right: "gave", why: "Use the past tense." }] });
    renderReview();

    await answer("give");
    await press(await screen.findByRole("button", { name: "Test yourself: use it in a sentence" }));
    const box = screen.getByRole("textbox", { name: "Your sentence" });
    fireEvent.change(box, { target: { value: "He give up in 2020." } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "3" });
    });
    expect(mockedGrade).not.toHaveBeenCalled();

    await press(screen.getByRole("button", { name: "Check sentence" }));

    expect(mockedSentence).toHaveBeenCalledWith(7, "He give up in 2020.");
    expect(await screen.findByText("Needs a fix")).toHaveClass("verdict-warn");
    expect(screen.getByText("gave", { selector: "mark" })).toHaveClass("sentence-fix");
    expect(screen.getByText("give", { selector: "s" })).toBeInTheDocument();
    expect(screen.getByText("gave", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByText("Use the past tense.")).toBeInTheDocument();
    expect(mockedGrade).not.toHaveBeenCalled();
  });

  it("a dictated sentence lands in the box and the microphone is released", async () => {
    const stopTrack = vi.fn();
    const stream = { getTracks: () => [{ stop: stopTrack }] };
    class FakeRecorder {
      mimeType = "audio/mp4";
      stream = stream;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start(): void {}
      stop(): void {
        this.ondataavailable?.({ data: new Blob(["m4a"]) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
      configurable: true,
    });
    mockedSession.mockResolvedValue([item(7, "give", "___ up")]);
    mockedTranscribe.mockResolvedValue("He gave up.");
    renderReview();

    await answer("give");
    await press(await screen.findByRole("button", { name: "Test yourself: use it in a sentence" }));
    await press(screen.getByRole("button", { name: "🎤 Speak" }));
    await press(screen.getByRole("button", { name: "■ Stop" }));

    expect(await screen.findByDisplayValue("He gave up.")).toBeInTheDocument();
    expect(mockedTranscribe).toHaveBeenCalledWith(7, expect.any(Blob));
    expect(stopTrack).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "🎤 Speak" })).toBeEnabled();
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
  });

  it("a sentence check failure is shown and the review goes on", async () => {
    mockedSession.mockResolvedValue([item(7, "give", "___ up")]);
    mockedSentence.mockRejectedValue(new ApiError("The language model timed out.", 502));
    renderReview();

    await answer("give");
    await press(await screen.findByRole("button", { name: "Test yourself: use it in a sentence" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Your sentence" }), { target: { value: "x" } });
    await press(screen.getByRole("button", { name: "Check sentence" }));

    expect(await screen.findByText("The language model timed out.")).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: /^Good/ })).toBeEnabled();
  });

  it("keys 1-4 grade like the buttons", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    renderReview();

    await answer("give");
    await screen.findByRole("button", { name: /^Good/ });
    await act(async () => {
      fireEvent.keyDown(window, { key: "4" });
    });

    expect(mockedGrade).toHaveBeenCalledWith(1, expect.objectContaining({ rating: 4 }));
  });

  it("form verdict explains the inflection", async () => {
    mockedSession.mockResolvedValue([item(1, "be had", "___ by a scam")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "form", auto_rating: 2, expected: "being had" }));
    renderReview();

    await answer("be had");

    expect(await screen.findByText("Wrong form")).toHaveClass("verdict-warn");
    expect(screen.getByText("being had", { selector: "mark" })).toHaveClass("verdict-hl-warn");
    expect(document.querySelector(".review-typed")).toHaveTextContent("be had");
  });

  it("an empty answer is labelled as no answer", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "wrong", auto_rating: 1 }));
    renderReview();

    await answer("");

    expect(await screen.findByText("No answer")).toHaveClass("verdict-bad");
    expect(document.querySelector(".review-typed")).toBeNull();
  });

  it("a typo is marked amber and shows where the slip is", async () => {
    mockedSession.mockResolvedValue([item(1, "reluctant", "___ to go")]);
    mockedCheck.mockResolvedValue(checked({ verdict: "typo", auto_rating: 3, expected: "reluctant" }));
    renderReview();

    await answer("reluctnat");

    expect(await screen.findByText("Typo")).toHaveClass("verdict-warn");
    expect(screen.getByText("reluctant", { selector: "mark" })).toHaveClass("verdict-hl-warn");
  });

  it("chunk question also shows the word's own translation", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    renderReview();

    expect(await screen.findByText("___ up")).toBeInTheDocument();
    expect(screen.getByText("сдаться")).toBeInTheDocument();
    expect(screen.getByText("давать, дарить")).toHaveClass("review-word-translation");
  });

  it("the explanation is shown up front and no hint is recorded", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    mockedCheck.mockResolvedValue(checked({ auto_rating: 3 }));
    renderReview();

    const input = await screen.findByRole("textbox", { name: "Answer" });
    expect(input).toHaveAttribute("maxlength", "200");
    expect(input).toHaveAttribute("placeholder", "Type the missing part");
    expect(screen.getByText("To hand something to someone.")).toHaveClass("review-explanation");
    expect(screen.queryByRole("button", { name: "What's this word?" })).not.toBeInTheDocument();
    await answer("give");
    expect(mockedCheck).toHaveBeenCalledWith(1, expect.objectContaining({ hint_used: false }));
  });

  it("grades from the sentence sheet", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    renderReview();

    await answer("give");
    await press(await screen.findByRole("button", { name: "Test yourself: use it in a sentence" }));
    await press(within(screen.getByRole("dialog")).getByRole("button", { name: /^Hard/ }));

    expect(mockedGrade).toHaveBeenCalledWith(1, expect.objectContaining({ rating: 2 }));
  });

  it("sends cyrillic answer unchanged", async () => {
    mockedSession.mockResolvedValue([item(1, "give", "___ up")]);
    renderReview();

    const input = await screen.findByRole("textbox", { name: "Answer" });
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(input).toHaveAttribute("autocapitalize", "none");
    expect(input).toHaveAttribute("spellcheck", "false");
    fireEvent.change(input, { target: { value: "пшму" } });
    // Enter submits the form.
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });

    expect(mockedCheck).toHaveBeenCalledWith(1, expect.objectContaining({ typed: "пшму" }));
    await grade(/^Good/);
    expect(mockedGrade).toHaveBeenCalledWith(1, expect.objectContaining({ typed: "пшму" }));
  });

  it("full card order: translations, explanation, usage, example, one line per family form", async () => {
    const family = [
      { word: "distinguishable", part_of_speech: "adjective", translation: "различимый" },
      { word: "distinction", part_of_speech: "noun", translation: "различие" },
    ];
    // The intro shows the full card; the back side of a review leaves out the example and family.
    const reviewItem = item(1, "distinguish", "___ up", { intro: true });
    reviewItem.card.word_family = family;
    mockedSession.mockResolvedValue([reviewItem]);
    renderReview();

    const panel = (await screen.findByRole("heading", { name: "distinguish" })).closest("div.review-card");
    const text = panel!.textContent!;
    const order = ["давать, дарить", "To hand something to someone.", "Usage", "She gave me a book.", "distinguishable"];
    const positions = order.map((part) => text.indexOf(part));
    expect(positions.every((pos) => pos >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    const lines = within(panel as HTMLElement).getAllByRole("listitem").slice(-2);
    expect(lines.map((line) => line.textContent)).toEqual([
      "distinguishable (adjective) — различимый",
      "distinction (noun) — различие",
    ]);
    expect(text).not.toContain("·");
  });

  it("asks for English on a translation prompt", async () => {
    mockedSession.mockResolvedValue([
      item(1, "give", "давать", { prompt: { kind: "translation", index: 0, masked: "давать", hint_translation: "" } }),
    ]);
    renderReview();

    expect(await screen.findByRole("textbox", { name: "Answer" })).toHaveAttribute("placeholder", "Type in English");
  });

  it.each([
    ["word", "verb", "Verb"],
    ["phrasal_verb", null, "Phrasal verb"],
  ] as const)("question chip for a %s card", async (entryType, pos, label) => {
    const question = item(1, "give", "___ up");
    question.card.entry_type = entryType;
    question.card.part_of_speech = pos;
    mockedSession.mockResolvedValue([question]);
    renderReview();

    expect(await screen.findByText(label, { selector: ".info-chip" })).toBeInTheDocument();
  });
});

describe("pronunciation", () => {
  // jsdom has no createObjectURL; stubAudio installs one and afterEach removes it again.
  const urlWithObjectUrl = URL as { createObjectURL?: (blob: Blob) => string };

  beforeEach(() => {
    mockedSummary.mockReset().mockResolvedValue(summary());
    mockedSession.mockReset().mockResolvedValue([item(21, "give", "___ up", { intro: true, srs_due_at: null })]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete urlWithObjectUrl.createObjectURL;
  });

  it("hides the speaker without server audio and speechSynthesis", async () => {
    expect("speechSynthesis" in window).toBe(false);
    renderReview();

    expect(await screen.findByRole("heading", { name: "give" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play pronunciation" })).not.toBeInTheDocument();
  });

  it("speaks the word in en-US on tap only, with an English voice", async () => {
    const speak = vi.fn();
    const usVoice = { lang: "en-US", name: "Samantha" };
    vi.stubGlobal("speechSynthesis", {
      speak,
      cancel: vi.fn(),
      getVoices: () => [{ lang: "ru-RU", name: "Milena" }, { lang: "en-GB", name: "Daniel" }, usVoice],
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        lang = "";
        voice: unknown = null;
        constructor(readonly text: string) {}
      },
    );
    renderReview();

    const speaker = await screen.findByRole("button", { name: "Play pronunciation" });
    expect(speak).not.toHaveBeenCalled();

    fireEvent.click(speaker);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: "give", lang: "en-US", voice: usVoice }));
  });

  function stubAudio(play: () => Promise<void>): string[] {
    const sources: string[] = [];
    vi.stubGlobal(
      "Audio",
      class {
        constructor(src: string) {
          sources.push(src);
        }
        play = play;
      },
    );
    urlWithObjectUrl.createObjectURL = () => "blob:give";
    return sources;
  }

  it("the back side shows the asked phrase with a speaker that reads it aloud", async () => {
    vi.stubGlobal("Telegram", { WebApp: { initData: "signed-init-data" } });
    const fetchMock = vi.fn(async () => new Response(new Blob(["mp3"]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    stubAudio(vi.fn(() => Promise.resolve()));
    mockedSession.mockResolvedValue([item(41, "being had", "___ by a scam")]);
    mockedCheck.mockResolvedValue(checked({ expected: "being had" }));
    renderReview({}, true);

    await answer("being had");
    expect((await screen.findByText("being had", { selector: "mark" })).closest("p")).toHaveTextContent(
      "being had by a scam",
    );
    await press(screen.getByRole("button", { name: "Play phrase" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [requested] = fetchMock.mock.calls[0] as unknown as [string];
    expect(new URL(requested, "https://x.test").searchParams.get("text")).toBe("being had by a scam");
  });

  it("plays server audio on tap with one authorized request per card", async () => {
    vi.stubGlobal("Telegram", { WebApp: { initData: "signed-init-data" } });
    const fetchMock = vi.fn(async () => new Response(new Blob(["mp3"]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const play = vi.fn(() => Promise.resolve());
    const sources = stubAudio(play);
    mockedSession.mockResolvedValue([item(31, "give", "___ up", { intro: true, srs_due_at: null })]);
    renderReview({}, true);

    // Shown without speechSynthesis; nothing is fetched or played before a tap.
    const speaker = await screen.findByRole("button", { name: "Play pronunciation" });
    expect(fetchMock).not.toHaveBeenCalled();

    // A double tap shares one request and plays once (no echo).
    fireEvent.click(speaker);
    fireEvent.click(speaker);
    await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    // Once loaded, a tap plays at once from memory.
    fireEvent.click(speaker);
    expect(play).toHaveBeenCalledTimes(2);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The word in the URL busts the HTTP cache when a card id is reused after a delete.
    expect(fetchMock).toHaveBeenCalledWith("/api/cards/31/audio?v=give", {
      headers: { "X-Telegram-Init-Data": "signed-init-data" },
    });
    expect(sources).toEqual(["blob:give", "blob:give"]);
  });

  it("falls back to speechSynthesis when server audio fails", async () => {
    const speak = vi.fn();
    vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => [] });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        lang = "";
        constructor(readonly text: string) {}
      },
    );
    const fetchMock = vi.fn(async () => new Response('{"detail":"TTS failed"}', { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const play = vi.fn(() => Promise.resolve());
    stubAudio(play);
    mockedSession.mockResolvedValue([item(32, "give", "___ up", { intro: true, srs_due_at: null })]);
    renderReview({}, true);

    fireEvent.click(await screen.findByRole("button", { name: "Play pronunciation" }));

    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: "give", lang: "en-US" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
  });
});

describe("formatInterval", () => {
  it("rounds before picking the unit", () => {
    expect(formatInterval(30)).toBe("<1m");
    expect(formatInterval(600)).toBe("10m");
    expect(formatInterval(3570)).toBe("1h");
    expect(formatInterval(43200)).toBe("12h");
    expect(formatInterval(86000)).toBe("1d");
    expect(formatInterval(345600)).toBe("4d");
  });
});
