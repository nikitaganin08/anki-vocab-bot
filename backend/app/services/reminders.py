from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from contextlib import suppress
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.bot.handler import ANOTHER_TOPIC_KEYBOARD, _web_app_keyboard
from app.core.config import get_settings
from app.models.app_settings import AppSettings
from app.models.review_log import ReviewLogEntry
from app.services.app_settings import get_app_settings
from app.services.review_stats import ReviewSummary, build_summary
from app.services.speaking import GenerateTopic, prepare_reminder, prepare_weekly_summary
from app.services.srs import DAY_START_HOUR, as_utc

logger = logging.getLogger(__name__)

BACKOFF_AFTER_IGNORED = 3
PAUSE_AFTER_IGNORED = 7
# Follow-ups while cards are still left today: every 3 hours, none from 21:00 on.
FOLLOW_UP_HOURS = 3
LAST_REMINDER_HOUR = 21

# Draft copy: no streaks, no guilt; "{cards}" is "12 cards", "{minutes}" a number.
REMINDER_TEMPLATES: tuple[str, ...] = (
    "{cards} for today, ~{minutes} min.",
    "Your words are waiting: {cards}, ~{minutes} min.",
    "A short session: {cards} in ~{minutes} min.",
    "Today's batch of words: {cards}, ~{minutes} min.",
    "Time to refresh your words: {cards}, ~{minutes} min.",
    "Your words for today: {cards}, ~{minutes} min.",
    "A little workout: {cards}, ~{minutes} min.",
    "Shall we refresh your memory? {cards}, ~{minutes} min.",
    "A ~{minutes} min review: {cards}.",
    "Time to review: {cards}, ~{minutes} min.",
    "Today's words are ready: {cards}, ~{minutes} min.",
    "A minute of English: {cards}, ~{minutes} min.",
)


def should_send(
    settings: AppSettings,
    now_local: datetime,
    due_total: int,
    today_local: date,
    last_sent_local: datetime | None = None,
    last_review_local: datetime | None = None,
) -> bool:
    if due_total <= 0 or settings.ignored_reminders >= PAUSE_AFTER_IGNORED:
        return False
    if not settings.reminder_hour <= now_local.hour < LAST_REMINDER_HOUR:
        return False
    first_today = settings.last_reminder_on != today_local
    if first_today:
        allowed = (
            settings.ignored_reminders < BACKOFF_AFTER_IGNORED or today_local.toordinal() % 2 == 0
        )
    else:
        # Follow-ups only for someone who keeps answering reminders.
        allowed = settings.ignored_reminders < BACKOFF_AFTER_IGNORED and last_sent_local is not None
    if not allowed:
        return False
    # Cards left after a session started before reminder_hour still get a reminder,
    # but never mid-session: 3 hours after the latest reminder or answer.
    touches = [t for t in (None if first_today else last_sent_local, last_review_local) if t]
    return not touches or now_local - max(touches) >= timedelta(hours=FOLLOW_UP_HOURS)


def _cards(count: int) -> str:
    return f"{count} card" if count == 1 else f"{count} cards"


def build_reminder_text(
    summary: ReviewSummary,
    anchor: str | None,
    template_index: int,
    weekly: str | None,
) -> str:
    template = REMINDER_TEMPLATES[template_index % len(REMINDER_TEMPLATES)]
    text = template.format(
        cards=_cards(summary.due_today + summary.new_today),
        minutes=max(summary.est_minutes, 1),
    )
    if anchor:
        text = f"{anchor[:1].upper()}{anchor[1:]} — {text[:1].lower()}{text[1:]}"
    return f"{text}\n\n{weekly}" if weekly else text


def _weekly_block(summary: ReviewSummary) -> str:
    active_days = sum(count > 0 for count in summary.heatmap[-8:-1])  # the 7 days before today
    lines = [
        "Weekly summary",
        f"Days reviewed: {active_days} of 7",
        f"Learned: +{summary.learned_delta_7d}",
    ]
    if summary.retention_30d is not None:
        lines.append(f"30-day retention: {round(summary.retention_30d * 100)}%")
    return "\n".join(lines)


def _reviewed_since(session: Session, since: datetime) -> bool:
    query = select(ReviewLogEntry.id).where(ReviewLogEntry.reviewed_at >= since).limit(1)
    return session.scalar(query) is not None


def _last_review_since(session: Session, since: datetime) -> datetime | None:
    latest = session.scalar(
        select(func.max(ReviewLogEntry.reviewed_at)).where(ReviewLogEntry.reviewed_at >= since)
    )
    return as_utc(latest) if latest else None


async def send_reminder_if_due(
    session_factory: Callable[[], Session], bot: Bot, now: datetime
) -> bool:
    now = as_utc(now)
    with session_factory() as session:
        settings = get_app_settings(session)
        tz = ZoneInfo(settings.timezone)
        now_local = now.astimezone(tz)
        today = (now_local - timedelta(hours=DAY_START_HOUR)).date()

        def day_start(day: date) -> datetime:
            return datetime.combine(day, time(DAY_START_HOUR), tzinfo=tz).astimezone(UTC)

        last_review = _last_review_since(session, day_start(today))
        last = settings.last_reminder_on
        # Any review on the reminder's day counts as an answer, also one before the reminder.
        answered = last is not None and _reviewed_since(session, day_start(last))
        summary = build_summary(session, settings, now)

        if answered:
            settings.ignored_reminders = 0
        elif last is not None and last < today:
            # Saved only together with a new reminder, so idle ticks never count it twice.
            settings.ignored_reminders += 1

        due_total = summary.due_today + summary.new_today
        last_sent_local = (
            as_utc(settings.last_reminder_at).astimezone(tz) if settings.last_reminder_at else None
        )
        last_review_local = last_review.astimezone(tz) if last_review else None
        if not should_send(
            settings, now_local, due_total, today, last_sent_local, last_review_local
        ):
            if answered:
                session.commit()
            return False

        first_today = settings.last_reminder_on != today
        weekly = _weekly_block(summary) if today.weekday() == 0 and first_today else None
        text = build_reminder_text(
            summary, settings.reminder_anchor, today.toordinal() + now_local.hour, weekly
        )
        config = get_settings()
        message = await bot.send_message(
            config.telegram_allowed_user_id,
            text,
            reply_markup=_web_app_keyboard(
                "Review", f"{config.resolved_telegram_webapp_url}?view=review"
            ),
        )
        previous = settings.reminder_message_id
        settings.reminder_message_id = message.message_id
        settings.last_reminder_on = today
        settings.last_reminder_at = now
        session.commit()
    await _delete_quietly(bot, config.telegram_allowed_user_id, previous)
    return True


async def _delete_quietly(bot: Bot, chat_id: int | None, message_id: int | None) -> None:
    """Remove the previous reminder; Telegram refuses after 48 hours, which is fine."""
    if chat_id is None or message_id is None:
        return
    with suppress(TelegramAPIError):
        await bot.delete_message(chat_id, message_id)


async def send_speaking_reminder_if_due(
    session_factory: Callable[[], Session],
    bot: Bot,
    generate_topic: GenerateTopic,
    now: datetime,
) -> bool:
    def prepare() -> str | None:
        with session_factory() as session:
            return prepare_reminder(session, generate_topic, now)

    # In a thread: the first reminder of the day asks the LLM for a topic.
    text = await asyncio.to_thread(prepare)
    if text is None:
        return False
    chat_id = get_settings().telegram_allowed_user_id
    message = await bot.send_message(
        chat_id, text, parse_mode="HTML", reply_markup=ANOTHER_TOPIC_KEYBOARD
    )
    with session_factory() as session:
        settings = get_app_settings(session)
        previous = settings.speaking_reminder_message_id
        settings.speaking_reminder_message_id = message.message_id
        session.commit()
    await _delete_quietly(bot, chat_id, previous)
    return True


async def send_speaking_weekly_if_due(
    session_factory: Callable[[], Session], bot: Bot, now: datetime
) -> bool:
    with session_factory() as session:
        summary = prepare_weekly_summary(session, now)
    if summary is None:
        return False
    chat_id = get_settings().telegram_allowed_user_id
    await bot.send_message(chat_id, summary.text, parse_mode="HTML")
    for message_id in summary.forward_message_ids:
        # The owner may have deleted the recording since; nothing to listen to then.
        with suppress(TelegramAPIError):
            await bot.forward_message(chat_id, chat_id, message_id)
    return True


async def run_reminder_loop(
    session_factory: Callable[[], Session],
    bot: Bot,
    generate_topic: GenerateTopic,
    interval_seconds: int = 300,
) -> None:
    # ponytail: single uvicorn worker; use an atomic DB claim if workers > 1
    while True:
        now = datetime.now(UTC)
        try:
            await send_reminder_if_due(session_factory, bot, now)
        except Exception:
            logger.exception("Reminder check failed")
        try:
            await send_speaking_weekly_if_due(session_factory, bot, now)
        except Exception:
            logger.exception("Speaking weekly summary failed")
        try:
            await send_speaking_reminder_if_due(session_factory, bot, generate_topic, now)
        except Exception:
            logger.exception("Speaking reminder check failed")
        await asyncio.sleep(interval_seconds)
