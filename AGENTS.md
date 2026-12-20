# anki-vocab-bot

## Project Overview

This repository contains a personal vocabulary assistant built as a monorepo with:
- a Python backend
- a React Telegram Web App frontend

The app receives words and stable expressions from Telegram, generates learning cards with an LLM, stores them in a local database, schedules them for FSRS review in the Telegram Mini App, and sends one daily review reminder.

## Product Scope

- Single-user Telegram bot
- Accepts:
  - single words
  - phrasal verbs
  - collocations
  - idioms
  - proverbs
  - short stable expressions
- Source input languages: Russian (`ru`) and English (`en`)
- Input length limit: 1 to 8 tokens
- The resulting card always targets an English lexical unit
- The LLM decides whether the input is a valid lexical unit or just a free-form phrase/sentence
- Telegram Web App (Mini App) with a review dashboard, the daily review flow, settings, and the word list (add words, search, filter, delete, toggle learning)
- FSRS review of learning cards with typed answers and usage chunks
- Daily review reminder from the bot
- Daily speaking practice: a topic with deck words, feedback on voice messages and video notes (see "Speaking practice")
- Bot copy is English, sentence case, like the Mini App (replies, buttons, reminders, bot profile and command list); Russian appears only as card data (translations, chunk translations) and the free-text `reminder_anchor`. The LLM is told to write `message_for_user` (rejections) in English
- The production migrations to the SRS model (chunks backfill, Anki deck import, General American IPA backfill) were run on 2026-10-17 and their scripts removed; the Anki integration itself (sync helper, `/api/anki/*`, `anki_*` card columns, sync token) was removed on 2026-10-18; see git history

## Architecture

### Monorepo Layout

- `backend/`
- `frontend/`

### Backend

- Python `3.12`
- `FastAPI`
- `aiogram`
- `Pydantic v2`
- `SQLAlchemy 2`
- `Alembic`
- `httpx`
- `fsrs` (py-fsrs) for spaced-repetition scheduling
- `SQLite` storage
- `uv` for dependency management and runtime commands
- Backend package layout:
  - `app/bot/` for Telegram bot runtime, handlers, formatter, and rate limiting
  - `app/core/` for settings and shared runtime config
  - `app/db/` for SQLAlchemy base and session setup
  - `app/models/` for ORM entities
  - `app/schemas/` for LLM contract validation
  - `app/clients/` for external integrations such as OpenRouter
  - `app/services/` for prompts and domain workflows

### Frontend

- `React 18`
- `TypeScript`
- `Vite`
- `TanStack Query`
- No router: views are switched by the `?view=` query parameter
- Theme follows Telegram: `Telegram.WebApp.themeParams` are mapped to CSS variables (`--tg-bg`, `--tg-text`, `--tg-hint`, `--tg-accent`, `--tg-accent-text`, `--tg-surface`) with light fallbacks; flat surfaces, no gradients, one accent button per screen
- Audio: see "Pronunciation". The speaker plays only on tap (no autoplay, no prefetch); it shows when `GET /api/settings` reports `tts_enabled` or `window.speechSynthesis` exists, and is hidden otherwise
- UI copy is English, sentence case (`<html lang="en">`); Russian appears only as card data (translations, chunk translations)
- `npm` for dependency management
- `npx` only for one-off scaffolding and CLI bootstrap commands

### Deployment

- Backend and frontend live in one repository
- Frontend is built into static assets and served by the backend under `/telegram/webapp/*`
- Production deploy is triggered by GitHub Actions on push to `master`
- The deploy workflow lives in `.github/workflows/deploy.yml`
- GitHub Actions builds and pushes the Docker image, then deploys it on the VPS over SSH
- Server setup (Docker, swap, key-only SSH, the `edge` network, edge nginx with TLS and the
  landing page, certbot) and the step-by-step move to a new server live in the private repository
  `nikitaganin08/vps` (`bootstrap.sh`, `README.md`), not here: this repository is public
- The deploy workflow writes everything this app needs on the server: `docker-compose.yml`
  (`restart: unless-stopped`), `.env` and the backup's `~/.backup-s3.env` rendered from GitHub
  Secrets (the only copy of the secrets; a required one left empty fails the deploy), the backup
  scripts and their cron entry
- Edge nginx (domain, TLS, other sites) lives outside this repository in `/opt/nginx` on the VPS;
  this repo owns only its `/anki/` routes in `deploy/nginx/anki.conf`, which the deploy workflow
  copies to `/opt/nginx/snippets/anki.conf` and applies with `nginx -t` + reload (restoring the
  previous file if the test fails)
- The deploy workflow also sets the bot's name, short description, description, command list (English; `/review`, `/find` and `/speak`) through the Bot API (`deploy/telegram/profile.py`). The app itself sets the menu button "Wordloop" for the owner's private chat on startup (`ensure_menu_button`; the bot-wide default does not read back reliably); it opens the Mini App in one tap, while a bot command can only reply with a button first. `/admin` was dropped from the command list as a duplicate (its handler still answers if typed)
- In production, admin access is expected through Telegram Web App auth tied to the allowed Telegram user; the signed init data is accepted for 24 hours after `auth_date` (`AUTH_MAX_AGE_SECONDS`), since Telegram keeps it while a Mini App stays open
- Docker uses a multi-stage build:
  - frontend build stage
  - backend dependency stage
  - runtime stage
- Persistent app data lives in `backend/data/app.db`

## Core Workflow

1. Telegram bot receives a text message from the allowed user.
2. Backend normalizes whitespace and validates the input length.
3. If the input has more than 8 tokens, the request is rejected before the LLM call.
4. The backend checks whether the same `source_text` already exists.
5. If a source-text duplicate is found, the backend returns the existing card and marks it as already in the dictionary.
6. If there is no source-text duplicate, the backend sends the input to OpenRouter.
7. The LLM either:
   - accepts the input as a valid lexical unit and returns a structured card
   - rejects the input as not being a stable expression
8. Rejected inputs are not stored.
9. Accepted inputs are normalized to a canonical English form.
10. The backend checks duplicates by `canonical_text_normalized`.
11. If a canonical duplicate is found, the backend returns the existing card and marks it as already in the dictionary.
12. Otherwise, the backend stores the card in SQLite.
13. The backend renders and sends the Telegram response from stored structured fields.
14. Cards with `frequency >= learn_threshold` (`app_settings`, default 3) are stored with `is_learning = true`; rarer cards and Britishisms (`british` from the LLM, not stored) are stored with `is_learning = false` and the bot asks "Frequency N/10. Learn it?" with "Learn" / "Skip" inline buttons (`learn:<id>` / `skip:<id>`) (also on a duplicate of a not-learning card). When the card has a `common_synonym`, the prompt names it ("More common in American English: …") and adds a "Use “<synonym>”" button (`alt:<id>`): the synonym is added (or found) as a learning card, the bot sends its card message to the chat, and the rare card stays in the dictionary as not learning.
15. Learning cards enter the FSRS review queue in the Mini App.
16. `/find <description>` lists up to a few candidate words with one "Add “word”" button each (`add:<word>`, only words that fit Telegram's 64-byte callback data); a press runs the same flow as sending that word (card message, rare-word prompt), rate-limited like messages.

## Review (SRS)

- Server-side scheduling with `fsrs.Scheduler(desired_retention=app_settings.desired_retention, learning_steps=(1m, 1d), relearning_steps=(10m,), enable_fuzzing=False)`: a new card is Again 1m, Good 1 day, Easy 2 days.
- Easy vs Good (`_outcomes`, shared by preview and grade): for a new/learning card whose Good is ≥ 1 day away, Easy = 2 × Good; for review/relearning cards FSRS Easy is capped at 2 × Good; review outcomes keep Good ≥ Hard + 1 day, Easy ≥ Good + 1 day.
- Due dates of a day or more count from the start of their study day (local midnight); intraday learning steps keep their exact time.
- SRS state lives on `cards` (`srs_card_json` = `fsrs.Card.to_json()`, `srs_due_at`, `srs_state`, `srs_reps`, `srs_lapses`); every graded answer is appended to `review_logs` (with the card state before, for undo). Intro screens of new cards are not logged.
- All datetimes are UTC; values read from SQLite are naive and go through `as_utc()`.
- The day starts at midnight in `app_settings.timezone` (default `Europe/Moscow`, then follows the device, see Settings below); daily limits (`new_per_day` 5, `reviews_per_day` 50) are counted per that window. Due reviews beyond the limit are reported as `backlog`.
- Session order: due learning/relearning cards, then due reviews by retrievability (highest first), then new learning cards (intro first, typed later).
- Prompt: a usage chunk with its `target` masked as `___` plus the chunk translation, rotating chunks per review; cards without chunks prompt with the Russian translations and expect `canonical_text`.
- Answer checking (`app/services/answer_check.py`): NFKC, casefold, curly apostrophes, trailing punctuation, ЙЦУКЕН→QWERTY layout fix; for a chunk prompt, the card's `canonical_text` typed where the sentence needs an inflected form ("be had" for "being had") is `form`; one Damerau-Levenshtein edit when the expected answer has 5+ chars is a `typo` (counts as correct).
- "Delete word" under the card on the intro of a new word only (confirm dialog, `DELETE /api/cards/{id}`): the card leaves the round without being graded.
- Question screen: a grey type chip (`info-chip`) on top of the card, `cardTypeLabel` in `src/entryTypes.ts`: the part of speech for a single word ("Verb"), the entry type for a phrase ("Phrasal verb"); chunk prompts show the chunk translation plus the word's own translations; the card's English explanation is always shown in the card, italic, under the translations, with the asked word and its inflections replaced by `___` (`maskWord`); there is no hint button and the Mini App always sends `hint_used: false` (the column stays for old logs).
- Auto rating: wrong → Again (1); `form` (or correct/typo with `hint_used`, old logs) → Hard (2); correct/typo → Good (3). Easy (4) only by user choice. On the back side the keys 1-4 grade like the buttons.
- A grade carries the `srs_due_at` the client saw; a mismatch (e.g. double tap) returns 409 and logs nothing.

## Reminders

- `app/services/reminders.py` runs a loop every 5 minutes in the FastAPI lifespan (only when `TELEGRAM_BOT_TOKEN` is set and `DISABLE_REMINDERS` is not `1`; single uvicorn worker assumed).
- The first reminder of a day comes at `reminder_hour` local time when cards are due, also when a session started earlier left some. While cards are still left today (`due_today + new_today > 0`), a follow-up comes every 3 hours (`FOLLOW_UP_HOURS`); every reminder waits 3 hours after the latest reminder (`app_settings.last_reminder_at`) or answer, so none lands mid-session; none from 21:00 on (`LAST_REMINDER_HOUR`) and none once everything is done; never mentions streaks.
- Backoff: after 3 ignored days only one reminder every other day and no follow-ups, after 7 paused until the next review; any review resets the counter. A day counts as ignored when reminders were sent and nothing was reviewed that day.
- Short rotating English templates with card count ("1 card", "12 cards") and minutes, optional `reminder_anchor` prefix, no warm-up chunk; Mondays add a "Weekly summary" block (days reviewed, learned, 30-day retention). Inline button "Review" opens the Mini App at `?view=review`.
- Each new reminder deletes the previous one of its kind (`app_settings.reminder_message_id`, `speaking_reminder_message_id`), so one reminder stays in the chat; a refused delete (Telegram allows it for 48 hours) is ignored silently.

## LLM Contract

The backend expects a structured JSON response from OpenRouter.
The backend stores the original request as `source_text` and the configured client model as
`llm_model`; the LLM does not echo either field.

Accepted result:
- `accepted = true`
- `source_language`
- `entry_type`
- `canonical_text`
- `transcription`
- `translation_variants`
- `explanation`
- `examples`
- `chunks`
- `word_family`
- `frequency`
- `frequency_note`
- `common_synonym` (optional)
- `british` (default false; not stored)
- `part_of_speech` (`noun`, `verb`, `adjective`, `adverb`, `interjection`; `entry_type` `word` only, else null; an unknown value becomes null)

Rejected result:
- `accepted = false`
- `message_for_user`

Validation rules:
- `source_language` must be one of:
  - `ru`
  - `en`
- `entry_type` must be one of:
  - `word`
  - `phrasal_verb`
  - `collocation`
  - `idiom`
  - `proverb`
  - `expression` (shown as "Phrase": linking phrases, fixed pairs, any other stable phrase)
- `canonical_text` must be English
- `transcription` is General American (US) IPA wrapped in slashes, e.g. `/ˈhɔːnt/` (no square brackets, no syllable dots, stress marks included, US vowels and r-coloured vowels instead of the British ɒ, əʊ, ɪə, eə, ʊə); multi-word units are transcribed word by word inside one pair of slashes; `null` only when the model cannot produce one. The format is a prompt rule, not validated
- `explanation` must be English and, by prompt rule, must not contain the word itself (older cards may; the hint masks it)
- `examples` must be English
- `translation_variants` must contain 2 to 3 Russian translations
- `examples` must contain 1 to 3 items (the prompt asks for exactly 1; older cards keep 3)
- `chunks` must contain 0 to 5 frequent usage chunks `{text, target, translation}`:
  - `text` is English, 2 to 6 words
  - `target` is the substring of `text` that realises `canonical_text` (case-insensitive, may be inflected)
  - `translation` is Russian
  - `[]` when the unit has no frequent chunks
- for multi-token canonical text, the first example or at least one chunk must reference it
- `word_family` has at most 3 items
- `frequency` must be in range `0..10`; the prompt anchors it to word rank in general English (10 = top 1000, 8 = top 5000, 5 = top 20000, 3 = specialist or literary, 0 = never used) and tells the model to use the whole scale. It is still the model's estimate, and cards stored before this keep their old, generous values (most 7-9)
- `common_synonym` is a clearly more common English word or short expression with the same main meaning, or `null` (also when it equals `canonical_text` or contains Cyrillic, and dropped by code when `frequency >= 7` and the card is not `british`, `COMMON_FREQUENCY`); stored on the card and used only by the rare-word prompt
- the learner studies American English: US spelling everywhere (`colour` → `color`), Russian input maps to the American word (лифт → `elevator`), `frequency` is rated by American usage; an English Britishism stays `canonical_text` with `british = true` and the American equivalent as `common_synonym` (`lorry` → `truck`), a British spelling alone is not one. The sentence check, speaking feedback and `/find` also treat British-only words and spellings as fixes or avoid them
- the prompt tells the LLM to reject function words on their own (articles, pronouns, auxiliaries, prepositions, conjunctions)

## Data Model

### `cards`

- `id`
- `source_text`
- `source_language`
- `entry_type`
- `canonical_text`
- `canonical_text_normalized` (unique)
- `transcription`
- `translation_variants_json`
- `explanation`
- `examples_json`
- `frequency`
- `frequency_note`
- `common_synonym` (nullable)
- `part_of_speech` (nullable; single words only, backfilled for older cards on 2026-12-14)
- `is_learning` (drives the review queue)
- `word_family_json`
- `chunks_json` (list of `{text, target, translation}`, default `[]`)
- `srs_card_json` (`fsrs.Card.to_json()`; null = never scheduled)
- `srs_due_at` (indexed copy of the FSRS due time)
- `srs_state` (`learning`, `review`, `relearning`; null = new)
- `srs_reps`
- `srs_lapses`
- `llm_model`
- `created_at`
- `updated_at`

### `review_logs`

- `id`
- `card_id` (FK `cards.id`, cascade delete)
- `reviewed_at`
- `rating` (1-4)
- `auto_rating`
- `overridden`
- `prompt_kind` (`chunk`, `translation`)
- `prompt_index`
- `typed_answer`
- `verdict` (`correct`, `typo`, `form`, `wrong`, `skipped`)
- `hint_used`
- `response_ms`
- `retrievability`
- `card_before_json` (for undo)
- `state_before`

### `speaking_sessions`

- `id`
- `recorded_at`
- `kind` (`voice`, `video_note`)
- `duration_seconds`
- `prompt_text` (null for free speech)
- `words_json` (`[{card_id, word, used}]`)
- `transcript`
- `filler_count`
- `natural_version`
- `next_time`
- `focus_check`
- `llm_model`
- `telegram_message_id` (the owner's message with the recording, a reference for forwarding; the file stays only in Telegram)
- `feedback_message_id` (the bot's feedback message; a recording sent as a reply to it continues this session)

### `speaking_issues`

- `id`
- `session_id` (FK `speaking_sessions.id`, cascade delete)
- `category` (`article`, `tense`, `verb_pattern`, `preposition`, `collocation`, `word_choice`, `word_order`, `agreement`, `grammar_other`)
- `wrong`, `right` (both null for a general note)
- `why`

### `daily_progress`

- `day` (study date, primary key): a day whose review goal was closed. Written by `record_goal_if_closed` after each grade when nothing due or new is left; today is also shown closed live. Past goals cannot be rebuilt from the logs, so the migration backfilled days with 5+ answers.
- `review_goal_met` (always true for now)

### `app_settings` (single row, `id = 1`)

- `timezone` (default `Europe/Moscow`; the Mini App replaces it with the device timezone)
- `reminder_hour` (default `10`)
- `reminder_anchor` (optional text, e.g. "after coffee")
- `new_per_day` (default `5`)
- `reviews_per_day` (default `50`)
- `desired_retention` (default `0.9`)
- `learn_threshold` (default `3`)
- `last_reminder_on`
- `last_reminder_at` (UTC time of the latest reminder, for follow-ups)
- `ignored_reminders`
- `reminder_message_id`, `speaking_reminder_message_id` (latest reminder of each kind, deleted by the next one)
- `speaking_enabled` (default true), `speaking_prompt`, `speaking_prompt_words_json`, `speaking_prompt_on`, `speaking_reminder_on`, `speaking_next_reminder_at`, `speaking_ignored`, `speaking_weekly_on`

## Backend API

### Public JSON API

- `GET /api/health`

### Web App API (Telegram Web App auth)

- `GET /api/cards` (filters include `is_learning`; each card carries `srs_state` and `srs_due_at`, both null until its first review)
- `POST /api/cards/batch`
- `PATCH /api/cards/{card_id}` (`{is_learning}`)
- `DELETE /api/cards/{card_id}`
- `GET /api/review/summary` (today goal as distinct cards: `done_today` + `due_today` + `new_today`, backlog, `new_extra` (new learning cards left beyond today's new limit), `due_all`, `days_away`, retention 30d, `hard_share_30d` and `again_share_30d` (Hard and Again shares of the same mature answers, null without any), learned, streak, heatmap (answers per day), `heatmap_goal_met` and `heatmap_speaking` (the same 98 days), forecast)
- `GET /api/review/session?size=10&include_backlog=false&only_new=false` (next round, `size` up to 200; the expected answer is not sent; `include_backlog=true` ignores the daily review cap; `only_new=true` serves only new learning cards beyond the daily new limit)
- `POST /api/review/{card_id}/check` (verdict, expected answer, auto rating, intervals; no DB write)
- `POST /api/review/{card_id}/grade` (409 on a stale `expected_due_at`)
- `POST /api/review/undo`
- `POST /api/review/{card_id}/sentence` (`{sentence}` → `{ok, corrected, issues: [{wrong, right, why}]}`: LLM feedback on the learner's own sentence with the card's word (a grammatical but unnatural sentence is not `ok` and gets a native-sounding `corrected`; `issues`: at most 4 fixes, `why` a few words, `wrong` and `right` both null for a general "not how people say it" note; none when `ok`); logs nothing and never changes the grade or schedule; 502 with the model's user message on failure)
- `POST /api/review/{card_id}/transcribe` (raw MediaRecorder audio as the body, `Content-Type` `audio/mp4`, `audio/webm`, `audio/ogg` or `audio/aac`, up to 2 MB → `{text}`: the dictated sentence written down by the audio model (`SPEAKING_LLM_MODEL`, `data_collection: deny`), mistakes kept for the sentence check; nothing is stored; 415 other format, 413 too large, 422 with the model's message without English speech, 502 on failure)
- `POST /api/review/translate` (`{text}` up to 60 chars → `{translation}`: what a wrong answer means; the first two translations of the deck card with that canonical text, else 1-2 Russian translations from `LLM_MODEL` (reasoning off), null when it is not English; nothing is stored; 502 on failure)
- `GET /api/cards/{card_id}/audio` (MP3 of `canonical_text`, or of one usage chunk / example with `?text=`, see "Pronunciation")
- `POST /api/clip` (browser extension, see "Browser extension"; bearer `CLIP_TOKEN` instead of Web App auth)
- `GET /api/speaking/stats` (last 30 days: `recordings`, `minutes`, `filler_rate`, `filler_rate_prev` (the 30 days before), `words_used`, `words_total`, `categories` `[{category, label, count}]`, and the latest 50 `sessions` `[{id, recorded_at, kind, duration_seconds, topic, filler_count, fix_count}]`)
- `GET /api/speaking/issues?category=` (all mistakes of one category, newest first; unknown category 422)
- `GET /api/speaking/sessions/{id}` (one recording: topic, words, transcript, fillers, natural version, next time, focus check, issues; 404 when missing)
- `GET /api/settings` (also read-only `tts_enabled`: `YANDEX_TTS_API_KEY` or `GOOGLE_TTS_API_KEY` is set)
- `PUT /api/settings` (`tts_enabled` is not required and is ignored)

### Telegram Webhook API

- `POST /telegram/webhook`

## Telegram Web App

Views are switched by `?view=` (`history.replaceState`, other params and the hash kept); unknown or missing values open `home`. The bot's `/review` command and reminders open `?view=review`. Screen content and the English UI copy follow the "Mini App" section of `docs/superpowers/specs/2026-10-17-srs-review-design.md`.

- Bottom tab bar (`src/components/TabBar.tsx`): Home (`home`), Words (`cards`), Speaking (`speaking`), Settings (`settings`). The review (`review`) has no tab since 2026-11-13: it opens from Home's buttons, reminders and `/review`. Hidden during a review; the Telegram BackButton leaves the review to Home.
- Home (`src/home/`): today's goal, progress first: headline "{done} of {total} done today" (total = `done_today + due_today + new_today` distinct cards; "Done for today" when total is 0), a thin progress bar, one row with "{left} left" and "~{est_minutes} min" at the right edge, then "Start" (the whole day in one round) and "Quick: 5 cards" (ends after 5 graded cards); when nothing is left today these two are replaced by "5 more new words" (`only_new`, shown when `new_extra > 0`) and "Postponed reviews (N)" (`include_backlog`, shown when `backlog > 0`), and no button at all when neither exists; retention tile (big number, "goal 90%", muted "Hard h% · Again a%" line) and learned tile, "Activity": the current month as a calendar (`src/home/Heatmap.tsx`; weekday header Monday first, a numbered cell per day, today outlined, future days blank; each past day split in two: the left half in the accent colour when the review goal was closed, the right half in violet `--speaking` when a speaking recording was analysed; header "Activity · {Month year}", below it the legend with counts "■ review N ■ speaking M of D days"; built from the last 98 days of `heatmap_goal_met` / `heatmap_speaking`). Home fills one screen above the tab bar: the calendar rows take the height that is left (22–44px each, capped), so the page scrolls only when even 22px rows do not fit (around 667px tall viewports), streak line (only from 3 days), forecast, backlog. After 3+ study days away with cards due it shows "Welcome back" instead: "5 minutes" (card cap from today's pace), "Regular session", "All at once (N)" (`include_backlog=true`).
- Review (`src/review/`): `useReviewSession` drives the flow in one round of up to 200 cards (`ROUND_SIZE`; every grade is saved at once; 5 for "Quick" and "5 more new words", also every "Another round" after them) from `GET /api/review/session`. New cards show an intro ("New word" chip, full card, "Got it"), and the typed question for that card comes two items later in the same round. Question → `check` → back side: one card whose top block (`lead` of `CardDetails`) holds a result chip (Correct green, Typo and Wrong form amber, Wrong and No answer red; "No answer" when nothing was typed), the asked sentence with the gap filled in and the right word marked (green or amber by verdict, neutral for wrong answers; for a chunk prompt its own speaker (`SpeakerButton` with `phrase`) sits right after the sentence) and, next to the chip, what was typed (struck through for wrong and followed by its meaning "— убеждать" from `POST /api/review/translate` once it loads (nothing on failure), a diff for a typo, nothing for no answer or a correct one), then the full card (translations, explanation, usage, example, word family; no "Delete word" on the back side) and, pinned to the bottom of the screen (`review-actions`, sticky) while a long card scrolls above them, the sentence button and four grade buttons "Again / Hard / Good / Easy" (auto rating highlighted; a wrong answer can still be graded Good by hand) → `grade`. Above the grade buttons sits the optional "Test yourself: use it in a sentence" button (outlined in the accent colour) opens a bottom sheet (`SentencePractice`, shared `Sheet`) over the card: "🎤 Speak" (`DictateButton`, shown where `getUserMedia` and `MediaRecorder` exist; tap to record, tap "■ Stop", "Listening…" while `POST /api/review/{card_id}/transcribe` runs, the text lands in the box, appended to what is there), a two-line text box (no autofocus), "Check sentence", then a "Looks good" / "Needs a fix" chip with the corrected sentence (words changed by the fix highlighted, a client-side word diff in `sentenceDiff.ts`) and a list of issues, one line each: "~~wrong~~ → **right**" plus a short reason (a general note has only the reason), the same four grade buttons (`GradeGrid`, auto rating highlighted; a press grades and moves on) and "Close"; the keys 1-4 are ignored inside the sheet and the card stays visible behind it. `grade` echoes `srs_due_at` verbatim as `expected_due_at`; a 409 refetches the round. A graded card that is due again within 30 minutes (Again, Hard on a learning step) is deferred in the same round with the new `srs_due_at` from the grade response, if another card is still left in the round; the round's total grows by one. It returns in earliest-due order once `srs_due_at` has passed and at least 3 other cards (`MIN_REPEAT_GAP`) have been graded, or as soon as the main queue runs out so the user does not wait on a timer. The last card of a round waits for the next round. After each round: "Round complete" with "Today X of Y" from the same distinct-card counts as Home (an Again does not count as done until the card passes); an empty session shows "Done for today".
- Full card (`CardDetails` in `src/review/IntroCard.tsx`, intro and back side): word + speaker + IPA → type chip (`cardTypeLabel`, same as the question) → translations → explanation (full English definition) → "Usage" chunks → one example → "Forms" (the word family), one form per line with the word in bold ("**distinguishable** (adjective) — различимый"). Word, speaker, IPA and type chip share one centred row.
- Speaking (`src/speaking/SpeakingView.tsx`, `GET /api/speaking/*`): tiles for the last 30 days (recordings, minutes, fillers per minute with the previous 30 days "7.1 → 4.3", deck words used), "Your patterns · 30 days" (mistake categories with a bar each, most frequent first) and the latest 50 recordings (date, duration, topic, fix count). A category opens a sheet with all its mistakes ("~~wrong~~ → **right**", reason, date); a mistake or a recording opens the recording sheet: topic, date, duration, kind, fillers, last focus, deck words ✅/❌, all fixes, "Say it like this", next time and the transcript under "What you said". Empty state: "No recordings yet".
- Settings (`src/settings/`): daily limits, desired retention, reminder hour and anchor, learn threshold, "Speaking practice" switch (`speaking_enabled`), timezone; saved with `PUT /api/settings`. On each Mini App load the shell saves the device timezone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) when it differs from the stored one; a zone picked by hand in Settings is replaced on the next load if the device reports another.
- Words (`src/pages/CardsPage.tsx`, sheets in `AddWordsSheet.tsx` and `CardSheet.tsx`, shared `src/components/Sheet.tsx`): a search box (debounced) with a "+" button, filter chips "All" / "Learning" / "Not learning" (`is_learning`), a second chip row by card type ("All types", Word, Phrasal verb, Collocation, Idiom, Proverb, Phrase; `type` in the query string, `entry_type` in the API) with a "What are these types?" sheet (`EntryTypesSheet`), then a compact row per card: status dot (blue new, amber learning/relearning, green review, grey not learning), word, primary translation and a right-hand label ("new", "today", "N d", "off"; the day follows the browser's local time). 50 cards per page with "Load more" (offset paging). `q` and `filter` live in the query string. "+" opens the "Add words" sheet (batch import, 5 words per request). A row tap opens a bottom sheet with the full card (`CardDetails`), a "Learning" switch (`PATCH /api/cards/{card_id}`), "Delete" (with a confirm dialog) and "Close"; Escape or a backdrop tap closes it and focus returns to the row.

The UI reads only from backend JSON endpoints.

Production exposure (`deploy/nginx/anki.conf`):
- `/anki/telegram/*` → Mini App static files and the webhook (secret token)
- `/anki/api/*` → every backend API route; each authenticates itself (Telegram Web App init data),
  except the health check
- other backend paths (e.g. FastAPI docs) are not exposed

## Speaking practice

- Spec: `docs/superpowers/specs/2026-11-12-speaking-practice-design.md` (spike results included).
- The owner answers with a voice message (OGG/Opus, up to 15 min, `MAX_SECONDS`) or a video note (MP4, up to 60 s) in the bot chat. `TelegramRecordingHandler` downloads it into memory and analyses it in a background task (a long recording takes longer than Telegram waits for the webhook reply); the file is never written to disk and no `file_id` is kept. A failed analysis is a reply to the recording with a "Try again" button (`retry_speaking`); the retry downloads the recording again from that reply's `reply_to_message`, so nothing is stored for it.
- Continuing after a pause: a recording sent as a reply to a feedback (or to the first recording) continues that session. The model hears the new part with the stored transcript as `earlier part` (transcript and fixes for the new part only; words used, natural version, next time and focus check for the whole answer); the session gets the joined transcript, summed duration, recounted fillers and the new fixes, last focus stays the one before the session, and a new feedback for the whole answer replaces the old message (deleted). A retry of a failed continuation ("Try again") is analysed as a new session: Telegram does not pass the recording's own reply target to the callback.
- One request to the audio model (`SPEAKING_LLM_MODEL`, default `google/gemini-helium`) through OpenRouter: `input_audio` with `format` `ogg` or `mp4` as is (no `ffmpeg`), `reasoning: {effort: low}`, `provider: {data_collection: deny}`. Contract `speaking_feedback` (`app/schemas/speaking.py`): `transcript` (verbatim, fillers kept), `words_used`, `fixes` (every real mistake, most useful first, sanity cap 20 (`MAX_FIXES`), `{wrong, right, why, category}`, category from a fixed list; all stored), `natural_version`, `next_time` (one thing), `focus_check` (`better`/`same`/`worse`/null), `worth_learning` (up to 3 collocations, phrasal verbs or other units from the fixes and natural version worth a card, dictionary form; not stored); `{ok: false, message_for_user}` without English speech (not stored). About $0.01 per minute (measured 2026-12-20: $0.008-0.010 for a 50 s answer; helium replaced 4-hydrogen: same per-token price and fixes, about a third fewer output tokens, so cheaper and a bit faster).
- Fillers are counted by code from the transcript, not by the model: hesitation sounds of any length (`ummm`, `uhm`, `errr`, `m-m-m`, `hmm`, also Cyrillic `эээ`, `ммм`) grouped as um, uh, er, erm, hmm, mm (`FILLER_PATTERNS`); `uh-huh` is not one. The prompt asks the model to write them only as um, uh, er or mm.
- Today's prompt (`today_prompt`): 3 learning cards (review state first) with their first translation, a topic with 2-3 questions from the card model (`LLM_MODEL`; Saturday is a story day; the topics of recordings from the last 14 days (`RECENT_TOPIC_DAYS`) are passed in so it writes something different, also in pattern) that must not contain the target words (a topic with any of their 4+ letter tokens is invalid and asked again once), the last `next_time`. The topic is stored as JSON in `app_settings.speaking_prompt` and rendered as Telegram HTML on each send (🎙 title, 📌 topic and numbered questions, 🎯 words with translations, 💡 last time, ⏱ footer; a follow-up has the title ⏰ "Still time for speaking today"); `/speak` sends it any time and lifts the backoff. The prompt message (from `/speak` and reminders) has a "🔄 Another topic" button (`another_topic`, `another_topic()`): a new topic for today with the same words (the current topic is passed with the recent ones so it differs), stored over the old one, and the message is edited in place; a recording after it is analysed against the new topic.
- Reminders (in the same 5-minute loop as review reminders, `prepare_reminder`): first at 15:00 local with the prompt, follow-ups (the whole prompt again, replacing the previous message) at a random 90-120 min gap, none at or after 21:00, none once a recording was analysed today; backoff like review reminders with its own counter (`speaking_ignored`). `speaking_enabled` (Settings switch) turns them off; recordings are still analysed.
- Weekly summary (`prepare_weekly_summary`, same loop): on Monday from 10:00 local (`WEEKLY_HOUR`), once (`app_settings.speaking_weekly_on`), a separate message about the week before when it has recordings: 📊 days recorded and minutes, 🗣 fillers per minute with the trend against the week before, 📚 deck words used, 🔁 the top 3 mistake categories with one real example each, 🎧 "play your first recording of last week, then the last one" with those two recordings forwarded from the chat (by `speaking_sessions.telegram_message_id`; a deleted one is skipped quietly), 👉 focus this week (the top category). The daily topic still comes at 15:00, also on Sundays.
- Chat reply (Telegram HTML): ✅ Feedback · duration, 🎯 last focus (whenever there was one; "no chance to tell" when the model could not judge), 🗣 fillers per minute, 📚 words ✅/❌, ✏️ the top 3 fixes (`SHOWN_FIXES`; struck-through wrong → bold right, italic reason) and the rest in a collapsed `<blockquote expandable>` "➕ N more", ✨ "Say it like this" in a blockquote, 👉 next time. Transcript and categories are stored, not shown. Under the feedback: an "Add “phrase”" button for each `worth_learning` phrase not yet in the dictionary (by `canonical_text_normalized`; the same `add:` callback as `/find`).

## Pronunciation

- Two providers behind one interface (`app/services/pronunciation.py`: `TtsClient.synthesize(text) -> bytes`, `PronunciationAudioError` on any failure): `YandexTtsClient` (Yandex SpeechKit v1) and `GoogleTtsClient` (Google Cloud Text-to-Speech). Proxied by the backend: `GET /api/cards/{card_id}/audio` (Web App auth) synthesizes `canonical_text` per request (or, with `?text=`, one of the card's usage chunks or examples; any other text is 400, so the endpoint cannot read arbitrary text aloud) and return `audio/mpeg` with `Cache-Control: private, max-age=31536000, immutable`. Nothing is stored on the server
- Provider selection (`get_tts_client` in `app/api/deps.py`): `YANDEX_TTS_API_KEY` set -> Yandex; else `GOOGLE_TTS_API_KEY` set -> Google; both set -> Yandex wins. `tts_enabled` is true when either key is set
- Inert until a key is set: 503 `Pronunciation is not configured`; unknown card 404; provider failure 502 (cause logged)
- Yandex request: `POST https://tts.api.cloud.yandex.net/speech/v1/tts:synthesize`, header `Authorization: Api-Key <key>`, form fields `text`, `lang=en-US`, `voice` (default `john`, the only English voice), `format=mp3`; no `folderId` with a service-account API key; the response body is raw MP3. Not verified live yet: `lang=en-US` with `john` is documented only on the SpeechKit voices page
- Yandex setup: Yandex Cloud account, billing account, service account with role `ai.speechkit-tts.user`, an API key for it; put `YANDEX_TTS_API_KEY` in `/opt/anki-vocab-bot/.env`, then `docker compose up -d app`
- Mini App: the first tap per card fetches the MP3 once per page load (object URL kept in memory, double taps share the request) and plays it with `new Audio`; on any failure, or without the key, it falls back to `speechSynthesis` (`en-US`, an English voice when listed), else stays silent
- Cost: Yandex SpeechKit is about 1342 RUB per 1M characters including VAT (the whole 1.1k-word deck is about 20 RUB). Google Chirp 3 HD has a free tier of 1M characters per month (a word is ~10 characters); set a quota on the Text-to-Speech API in the GCP console so a bug cannot run up a bill

## Browser extension

- `extension/` is a Chrome (Manifest V3) extension: select text, right-click, "Add “…” to Wordloop". The service worker posts `{text}` to `POST {url}/api/clip` with `Authorization: Bearer <token>` and shows a notification (added, already in the dictionary, or the rejection message). The backend also sends the usual bot messages to the allowed user (`app/bot/notify.py`, Bot API `sendMessage`): the card message and, for a rare word, the "Learn / Skip / Use synonym" prompt; a Telegram failure is only logged.
- `POST /api/clip` (`app/api/clip.py`) runs the same import as `/api/cards/batch` for one text (`import_source_text`), so rare words are stored not-learning like everywhere else. Auth is `require_clip_token`: `CLIP_TOKEN` from `.env`, constant-time compare; unset token → 503, wrong → 401. Inert until the token is set.
- Install: `chrome://extensions` → Developer mode → Load unpacked → `extension/`; the options page takes the API address (`https://<domain>/anki`) and the token, and asks Chrome for access to that origin only.

## Backups

- `deploy/backup/backup.sh` runs daily from the VPS user's cron (`17 4 * * *`): consistent SQLite online copy, `integrity_check`, gzip into `~/backups/wordloop/app-<timestamp>.db.gz`, 14 days kept (log: `backup.log` next to them). The deploy workflow keeps the scripts in `/opt/anki-vocab-bot/backup/` and installs the cron entry.
- Off-site copy: if `~/.backup-s3.env` exists on the VPS (written by the deploy from the `S3_*` GitHub Secrets; `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, optional `S3_ENDPOINT` default `https://storage.yandexcloud.net` and `S3_REGION` default `ru-central1`), `backup.sh` also uploads each copy to that S3-compatible bucket with `curl --aws-sigv4` (credentials via curl's stdin config, not the command line); an upload failure prints `off-site copy FAILED` and exits 1 after the local copy is done. To restore from the bucket, download the object in the Yandex Cloud console and pass it to `restore.sh`. Bucket setup: a private bucket, a service account with role `storage.uploader` and a static access key; optionally a lifecycle rule that expires objects after 30 days.
- Restore: `/opt/anki-vocab-bot/backup/restore.sh ~/backups/wordloop/app-<timestamp>.db.gz` (checks the copy, stops the app, keeps the current database as `app.db.before-restore`, starts the app).
- `make pull-backups` copies the server's backups to `~/Backups/wordloop` on the dev machine (off-server copy; `BACKUP_HOST` overrides the ssh host).
- `.env` (tokens, keys) is not backed up: the deploy rewrites it from GitHub Secrets (`TELEGRAM_*`, `OPENROUTER_API_KEY`, `YANDEX_TTS_API_KEY`, `CLIP_TOKEN`, `S3_*`); change a secret there, not on the server.

## Configuration

Required environment variables:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ALLOWED_USER_ID`
- `TELEGRAM_WEBHOOK_URL`
- `TELEGRAM_WEBHOOK_SECRET`
- `TELEGRAM_WEBAPP_URL`
- `OPENROUTER_API_KEY`
- `DATABASE_URL` (default: `sqlite:///backend/data/app.db`)
- `LLM_MODEL` (default: `anthropic/claude-haiku-5.5`)
  - The client sends `reasoning` per request kind: card creation `{enabled: false}` (same cards, half the time and cost on Haiku 5.5), sentence check `{effort: low}`, `/find` lookup nothing (model default); models without reasoning ignore it

Optional:
- `YANDEX_TTS_API_KEY` (Yandex SpeechKit; takes precedence over Google when both are set)
- `YANDEX_TTS_VOICE` (default: `john`, the only English voice)
- `GOOGLE_TTS_API_KEY` (Google Cloud Text-to-Speech; with neither key set, pronunciation endpoints return 503)
- `GOOGLE_TTS_VOICE` (default: `en-US-Chirp3-HD-Aoede`; the language code is taken from the name)
- `SPEAKING_LLM_MODEL` (default: `google/gemini-helium`; must accept audio input)
- `DISABLE_REMINDERS=1` turns off the reminder loop (set in tests)

Review preferences (timezone, reminder hour, limits, retention, learn threshold) live in `app_settings`, edited via `PUT /api/settings`.

## Development Commands

### Backend

- Install deps: `uv sync`
- Run app: `uv run ...`
- Run tests: `uv run pytest`
- Lint: `uv run ruff check`
- Format: `uv run ruff format`

### Frontend

- Install deps: `npm install`
- Run dev server: `npm run dev`
- Build frontend: `npm run build`

### Root-level helpers

The repository should maintain a `Makefile` with at least:
- `make backend-dev`
- `make frontend-dev`
- `make test`
- `make build-frontend`

## Testing Scope

Required in the first implementation:
- backend unit tests
- frontend component tests

Focus areas:
- acceptance/rejection of lexical units
- deduplication by source text and canonical form
- card persistence
- answer checking (layout, typos, inflected chunk targets)
- FSRS scheduling, session queue limits and the midnight day boundary, grade/undo
- review summary metrics and reminder decisions
- rare-word confirmation
- Telegram Web App rendering of API data and the review flow (intro → typed, check → grade, 409 refetch)

## Defaults and Constraints

- Single-user only in the first version
- Telegram runs in webhook mode; the deploy sets `allowed_updates` to `message` and `callback_query` (without `callback_query` the inline buttons never reach the bot and spin forever)
- Rate limit: no more than 5 requests per minute from the allowed user
- Review defaults: 5 new / 50 reviews per day, desired retention 0.9, learn threshold 3, reminder at 10:00, day starts at local midnight, timezone follows the device
- Default LLM model: `anthropic/claude-haiku-5.5`
- Cards are rejected when the model is not confident the input is a stable lexical unit
- Backend is the source of truth for all stored cards and review state

## Landing the Plane (Session Completion)

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **Run quality gates** (if code changed) - Tests, linters, builds
2. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   git push
   git status  # MUST show "up to date with origin"
   ```
3. **Clean up** - Clear stashes, prune remote branches
4. **Verify** - All changes committed AND pushed
5. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds
