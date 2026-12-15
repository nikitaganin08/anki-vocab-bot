from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache

from aiogram import Bot, Dispatcher, F, Router
from aiogram.filters import Command
from aiogram.types import MenuButtonWebApp, WebAppInfo

from app.bot.handler import (
    ANOTHER_TOPIC,
    RETRY_SPEAKING,
    SynonymSwap,
    TelegramAddCallbackHandler,
    TelegramAdminWebAppHandler,
    TelegramDescriptionLookupHandler,
    TelegramLearnCallbackHandler,
    TelegramRecordingHandler,
    TelegramReviewWebAppHandler,
    TelegramSpeakHandler,
    TelegramTextHandler,
)
from app.bot.rate_limiter import InMemoryRateLimiter
from app.clients.openrouter import OpenRouterClient
from app.core.config import get_settings
from app.db.session import SessionLocal
from app.models.card import Card
from app.services.card_service import CardServiceResult, apply_source_text
from app.services.speaking import (
    GenerateTopic,
    RecordingReply,
    analyse_recording,
    another_topic,
    prompt_for_speak_command,
    remember_feedback,
)


@dataclass(slots=True)
class BotRuntime:
    bot: Bot
    dispatcher: Dispatcher
    webhook_secret: str
    generate_speaking_topic: GenerateTopic


def _build_apply_source_text(client: OpenRouterClient) -> Callable[[str], CardServiceResult]:
    def process_source_text(source_text: str) -> CardServiceResult:
        with SessionLocal() as session:
            return apply_source_text(session, client, source_text)

    return process_source_text


def _set_learning(card_id: int, is_learning: bool) -> Card | None:
    with SessionLocal() as session:
        card = session.get(Card, card_id)
        if card is None:
            return None
        card.is_learning = is_learning
        session.commit()
        return card


def _build_swap_for_synonym(client: OpenRouterClient) -> Callable[[int], SynonymSwap | None]:
    def swap(card_id: int) -> SynonymSwap | None:
        with SessionLocal() as session:
            card = session.get(Card, card_id)
            if card is None or not card.common_synonym:
                return None
            old = card.canonical_text
            result = apply_source_text(session, client, card.common_synonym)
            if result.card is None:
                return SynonymSwap(old=old, result=None)
            # The user picked this word, so it is learned whatever its own frequency is;
            # the rare word stays in the dictionary as it was (not learning).
            result.card.is_learning = True
            session.commit()
            session.refresh(result.card)
            return SynonymSwap(old=old, result=result)

    return swap


def _build_speak_prompt(client: OpenRouterClient) -> Callable[[], str]:
    def get_prompt() -> str:
        with SessionLocal() as session:
            return prompt_for_speak_command(
                session, client.generate_speaking_topic, datetime.now(UTC)
            )

    return get_prompt


def _build_another_topic(client: OpenRouterClient) -> Callable[[], str]:
    def get_another_topic() -> str:
        with SessionLocal() as session:
            return another_topic(session, client.generate_speaking_topic, datetime.now(UTC))

    return get_another_topic


def _build_analyse_recording(
    client: OpenRouterClient,
) -> Callable[[bytes, str, str, int, int, int | None], RecordingReply]:
    def analyse(
        audio: bytes,
        kind: str,
        audio_format: str,
        duration_seconds: int,
        message_id: int,
        reply_to: int | None,
    ) -> RecordingReply:
        with SessionLocal() as session:
            return analyse_recording(
                session,
                client.review_speaking,
                audio=audio,
                kind=kind,
                audio_format=audio_format,
                duration_seconds=duration_seconds,
                llm_model=client.model,
                now=datetime.now(UTC),
                telegram_message_id=message_id,
                reply_to=reply_to,
            )

    return analyse


def _remember_feedback(session_id: int, message_id: int) -> None:
    with SessionLocal() as session:
        remember_feedback(session, session_id, message_id)


async def ensure_menu_button(bot: Bot) -> None:
    """The menu button next to the message field opens the Mini App in one tap.

    Set for the owner's private chat: the bot-wide default does not read back reliably.
    """
    settings = get_settings()
    url = settings.resolved_telegram_webapp_url
    chat_id = settings.telegram_allowed_user_id
    if not url or chat_id is None:
        return
    current = await bot.get_chat_menu_button(chat_id=chat_id)
    if (
        isinstance(current, MenuButtonWebApp)
        and current.text == "Wordloop"
        and current.web_app.url == url
    ):
        return
    await bot.set_chat_menu_button(
        chat_id=chat_id,
        menu_button=MenuButtonWebApp(text="Wordloop", web_app=WebAppInfo(url=url)),
    )


def build_bot_router(
    text_handler: TelegramTextHandler,
    description_lookup_handler: TelegramDescriptionLookupHandler,
    admin_handler: TelegramAdminWebAppHandler,
    review_handler: TelegramReviewWebAppHandler,
    learn_callback_handler: TelegramLearnCallbackHandler,
    add_callback_handler: TelegramAddCallbackHandler,
    speak_handler: TelegramSpeakHandler,
    recording_handler: TelegramRecordingHandler,
) -> Router:
    router = Router()

    @router.message(Command("speak"))
    async def handle_speak_command(message) -> None:
        await speak_handler.handle_message(message)

    @router.message(F.voice | F.video_note)
    async def handle_recording(message) -> None:
        await recording_handler.handle_message(message)

    @router.callback_query(F.data == ANOTHER_TOPIC)
    async def handle_another_topic(callback) -> None:
        await speak_handler.handle_another_topic(callback)

    @router.callback_query(F.data == RETRY_SPEAKING)
    async def handle_retry_speaking(callback) -> None:
        await recording_handler.handle_retry(callback)

    @router.message(Command("admin"))
    async def handle_admin_command(message) -> None:
        await admin_handler.handle_message(message)

    @router.message(Command("review"))
    async def handle_review_command(message) -> None:
        await review_handler.handle_message(message)

    @router.callback_query(F.data.regexp(r"^(learn|skip|alt):\d+$"))
    async def handle_learn_callback(callback) -> None:
        await learn_callback_handler.handle_callback(callback)

    @router.callback_query(F.data.startswith("add:"))
    async def handle_add_callback(callback) -> None:
        await add_callback_handler.handle_callback(callback)

    @router.message(Command("find"))
    async def handle_find_command(message) -> None:
        await description_lookup_handler.handle_message(message)

    @router.message(F.text)
    async def handle_text_message(message) -> None:
        await text_handler.handle_message(message)

    return router


def build_bot_runtime() -> BotRuntime:
    settings = get_settings()
    settings.validate_runtime_config()
    settings.validate_webhook_config()
    assert settings.telegram_bot_token is not None
    assert settings.openrouter_api_key is not None
    assert settings.telegram_allowed_user_id is not None
    assert settings.telegram_webhook_secret is not None
    assert settings.resolved_telegram_webapp_url is not None

    bot = Bot(token=settings.telegram_bot_token)
    dispatcher = Dispatcher()
    openrouter_client = OpenRouterClient(
        api_key=settings.openrouter_api_key,
        model=settings.llm_model,
    )
    speaking_client = OpenRouterClient(
        api_key=settings.openrouter_api_key,
        model=settings.speaking_llm_model,
        timeout_seconds=180.0,  # audio of up to 15 minutes
    )
    rate_limiter = InMemoryRateLimiter(limit=5, window_seconds=60.0)
    text_handler = TelegramTextHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        apply_source_text=_build_apply_source_text(openrouter_client),
        rate_limiter=rate_limiter,
    )
    description_lookup_handler = TelegramDescriptionLookupHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        lookup_candidates_from_description=openrouter_client.lookup_candidates_from_description,
        rate_limiter=rate_limiter,
    )
    admin_handler = TelegramAdminWebAppHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        webapp_url=settings.resolved_telegram_webapp_url,
    )
    review_handler = TelegramReviewWebAppHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        webapp_url=settings.resolved_telegram_webapp_url,
    )
    learn_callback_handler = TelegramLearnCallbackHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        set_learning=_set_learning,
        swap_for_synonym=_build_swap_for_synonym(openrouter_client),
    )
    add_callback_handler = TelegramAddCallbackHandler(
        allowed_user_id=settings.telegram_allowed_user_id,
        apply_source_text=_build_apply_source_text(openrouter_client),
        rate_limiter=rate_limiter,
    )
    dispatcher.include_router(
        build_bot_router(
            text_handler,
            description_lookup_handler,
            admin_handler,
            review_handler,
            learn_callback_handler,
            add_callback_handler,
            TelegramSpeakHandler(
                allowed_user_id=settings.telegram_allowed_user_id,
                get_prompt=_build_speak_prompt(openrouter_client),
                get_another_topic=_build_another_topic(openrouter_client),
            ),
            TelegramRecordingHandler(
                allowed_user_id=settings.telegram_allowed_user_id,
                analyse=_build_analyse_recording(speaking_client),
                remember_feedback=_remember_feedback,
                rate_limiter=rate_limiter,
            ),
        )
    )

    return BotRuntime(
        bot=bot,
        dispatcher=dispatcher,
        webhook_secret=settings.telegram_webhook_secret,
        generate_speaking_topic=openrouter_client.generate_speaking_topic,
    )


@lru_cache(maxsize=1)
def get_bot_runtime() -> BotRuntime:
    return build_bot_runtime()
