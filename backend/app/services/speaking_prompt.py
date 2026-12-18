"""LLM prompts for speaking practice: today's topic (text model) and feedback (audio model)."""

from __future__ import annotations

import base64
from typing import Any

from app.schemas.speaking import ISSUE_CATEGORIES

TOPIC_PROMPT = """You write a short daily speaking task for an adult English learner (B1-B2,
first language Russian) who records a 1-3 minute voice message.
Respond with a single JSON object only: {"topic": "...", "questions": ["...", "..."]}.
- topic: a few plain words about everyday life, work, plans, memories or opinions, e.g.
  "a place you'd like to go back to". No exam-style or abstract philosophical topics.
- questions: 2 or 3 short open questions that lead from easy to a bit deeper.
- When words are given, they are the learner's target words: the learner must bring them into
  the answer on their own, so the task must not give them away. Pick a topic where they could
  come up naturally. The topic and the questions must NOT contain any of the words or their
  forms (for "free": no "free time", "freely"; for "somewhat": no "somewhat"). Use other
  wording, e.g. "spare hours" instead of "free time". Check every question before answering.
- Recent topics are tasks the learner already had: write something clearly different, not
  the same idea in other words and not the same pattern (if most of them are "a time you...",
  do not start with "a time you").
- When it is a story day, the topic asks for a personal story and the questions guide its
  beginning, middle and end.
- Do not add other fields."""


def build_speaking_topic_messages(
    words: list[str], story_day: bool, recent: list[str]
) -> list[dict[str, Any]]:
    lines = [f"words: {', '.join(words) if words else 'none'}"]
    lines.append(f"story day: {'yes' if story_day else 'no'}")
    lines.append(
        "recent topics:" + "".join(f"\n- {t}" for t in recent) if recent else "recent topics: none"
    )
    return [
        {"role": "system", "content": TOPIC_PROMPT},
        {"role": "user", "content": "\n".join(lines)},
    ]


FEEDBACK_PROMPT = f"""You are a friendly, precise English speaking coach. The learner (first
language Russian, B1-B2) recorded a voice message answering a speaking task. Listen to it.
Respond with a single JSON object only:
{{"ok": true, "transcript": "...", "words_used": [{{"word": "...", "used": true}}],
"fixes": [{{"wrong": "..." | null, "right": "..." | null, "why": "...", "category": "..."}}],
"natural_version": "..." | null, "next_time": "...",
"focus_check": "better" | "same" | "worse" | null, "worth_learning": ["..."]}}
- transcript: verbatim, exactly as spoken, keeping repetitions and every hesitation sound. Write
  hesitation sounds only as um, uh, er or mm (never in Cyrillic, never as "...").
- words_used: one item per given word, in the given order; used is true when the learner said
  it in any inflected form. [] when no words are given.
- fixes: every real mistake in the recording (at most 20), the most useful first (the first three
  are shown to the learner, the rest are collapsed); never praise; ignore self-corrections the
  learner already fixed while speaking. wrong is the exact
  fragment as spoken, right is the corrected fragment, why is a few words in English (up to 8).
  For "grammatical but not how people say it", give the natural wording as right. Only when the
  problem has no fragment to point at, wrong and right are both null.
  The learner studies American English: a British-only word (flat, lorry, fortnight) is a
  word_choice fix with the American one as right, why e.g. "US: apartment". Ignore accent.
  category is one of: {", ".join(ISSUE_CATEGORIES)} (verb_pattern: gerund vs infinitive and
  verb + preposition patterns).
- natural_version: 1-3 sentences rewriting the weakest part the way an American would say
  it, not the whole answer; null when there is nothing to improve.
- next_time: exactly one concrete thing to work on in the next recording, under 150 characters.
  Pick the most useful one. Instead of "stop saying um", suggest a thinking phrase such as
  "let me think" or "the thing is".
- focus_check: whether the learner followed last time's focus: better, same or worse; null when
  there is no last focus or the recording gives no chance to tell.
- worth_learning: at most 3 stable lexical units worth a vocabulary card, taken from your right
  fragments and natural_version: collocations, phrasal verbs, idioms, fixed phrases or a useful
  single word the learner got wrong or did not know (make a decision, put off, the thing is).
  Each in its dictionary form (make a decision, not made a decision), 1-6 words, no pronouns
  where a placeholder fits (keep in touch, not keep in touch with him). Skip trivial ones a B2
  learner knows (go home, very good) and the given words. [] when there is nothing worth it.
- When an earlier part is given, this recording continues the same answer after a pause and the
  earlier part was already reviewed: transcript, fixes and worth_learning cover only this
  recording; words_used, natural_version, next_time and focus_check cover the whole answer,
  earlier part included.
- If there is no English speech in the recording (silence, noise, another language), respond
  {{"ok": false, "message_for_user": "..."}} with one short English sentence.
- Do not add other fields."""


TRANSCRIBE_PROMPT = """The learner (first language Russian) dictated one English sentence with a
given word to practise it. Write down what they said.
Respond with a single JSON object only: {"ok": true, "text": "..."}.
- text: the sentence exactly as spoken, words and grammar unchanged (mistakes are checked later,
  so never correct them), without hesitation sounds, with normal capitalisation and punctuation.
  Spell the given word as written when the learner says it.
- If there is no English speech (silence, noise, another language), respond
  {"ok": false, "message_for_user": "..."} with one short English sentence.
- Do not add other fields."""


def _audio_part(audio: bytes, audio_format: str) -> dict[str, Any]:
    return {
        "type": "input_audio",
        "input_audio": {"data": base64.b64encode(audio).decode(), "format": audio_format},
    }


def build_transcribe_messages(
    *, audio: bytes, audio_format: str, word: str
) -> list[dict[str, Any]]:
    return [
        {"role": "system", "content": TRANSCRIBE_PROMPT},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": f"word: {word}"},
                _audio_part(audio, audio_format),
            ],
        },
    ]


def build_speaking_feedback_messages(
    *,
    audio: bytes,
    audio_format: str,
    prompt_text: str | None,
    words: list[str],
    last_focus: str | None,
    earlier_part: str | None = None,
) -> list[dict[str, Any]]:
    context = [
        f"task: {prompt_text}" if prompt_text else "task: free speech, no task was given",
        f"words: {', '.join(words) if words else 'none'}",
        f"last focus: {last_focus or 'none'}",
    ]
    if earlier_part:
        context.append(f"earlier part: {earlier_part}")
    return [
        {"role": "system", "content": FEEDBACK_PROMPT},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "\n".join(context)},
                _audio_part(audio, audio_format),
            ],
        },
    ]
