from __future__ import annotations

from datetime import datetime
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.models.card import Card, EntryType, SourceLanguage
from app.schemas.llm import CardChunk, WordFamilyItem, valid_chunks
from app.services.srs import as_utc


class CardResponse(BaseModel):
    id: int
    source_text: str
    source_language: SourceLanguage
    entry_type: EntryType
    part_of_speech: str | None
    canonical_text: str
    canonical_text_normalized: str
    transcription: str | None
    translation_variants: list[str]
    word_family: list[WordFamilyItem]
    explanation: str
    examples: list[str]
    chunks: list[CardChunk]
    frequency: int
    frequency_note: str | None
    is_learning: bool
    srs_state: str | None
    srs_due_at: datetime | None
    llm_model: str
    created_at: datetime
    updated_at: datetime

    @classmethod
    def from_card(cls, c: Card) -> "CardResponse":
        return cls(
            id=c.id,
            source_text=c.source_text,
            source_language=c.source_language,
            entry_type=c.entry_type,
            part_of_speech=c.part_of_speech,
            canonical_text=c.canonical_text,
            canonical_text_normalized=c.canonical_text_normalized,
            transcription=c.transcription,
            translation_variants=c.translation_variants_json,
            word_family=c.word_family_json or [],
            explanation=c.explanation,
            examples=c.examples_json,
            chunks=valid_chunks(c.chunks_json),
            frequency=c.frequency,
            frequency_note=c.frequency_note,
            is_learning=c.is_learning,
            srs_state=c.srs_state,
            srs_due_at=as_utc(c.srs_due_at) if c.srs_due_at else None,
            llm_model=c.llm_model,
            created_at=c.created_at,
            updated_at=c.updated_at,
        )


class CardListResponse(BaseModel):
    items: list[CardResponse]
    total: int
    offset: int
    limit: int


BatchImportItemStatus = Literal[
    "created",
    "duplicate_source",
    "duplicate_canonical",
    "rejected",
    "invalid_input",
    "upstream_error",
]


class CardBatchImportRequest(BaseModel):
    source_texts: list[str] = Field(min_length=1, max_length=50)


class CardBatchImportItemResponse(BaseModel):
    source_text: str
    status: BatchImportItemStatus
    card_id: int | None = None
    canonical_text: str | None = None
    message: str | None = None


class CardBatchImportSummaryResponse(BaseModel):
    total: int
    created: int
    duplicate_source: int
    duplicate_canonical: int
    rejected: int
    invalid_input: int
    upstream_error: int


class CardBatchImportResponse(BaseModel):
    items: list[CardBatchImportItemResponse]
    summary: CardBatchImportSummaryResponse


class CardPatchRequest(BaseModel):
    is_learning: bool


PromptKind = Literal["chunk", "translation"]


class ReviewPromptResponse(BaseModel):
    kind: PromptKind
    index: int
    masked: str
    hint_translation: str


class ReviewSessionItemResponse(BaseModel):
    card: CardResponse
    intro: bool
    prompt: ReviewPromptResponse
    srs_due_at: datetime | None


class ReviewSessionResponse(BaseModel):
    items: list[ReviewSessionItemResponse]


class SentenceRequest(BaseModel):
    sentence: str = Field(min_length=1, max_length=300)


class TranscriptResponse(BaseModel):
    text: str


class TranslateRequest(BaseModel):
    text: str = Field(min_length=1, max_length=60)


class TranslateResponse(BaseModel):
    translation: str | None


class SentenceIssueResponse(BaseModel):
    wrong: str | None
    right: str | None
    why: str


class SentenceFeedbackResponse(BaseModel):
    ok: bool
    corrected: str | None
    issues: list[SentenceIssueResponse]


class ReviewCheckRequest(BaseModel):
    typed: str = Field(max_length=200)
    prompt_kind: PromptKind
    prompt_index: int = Field(ge=0)
    hint_used: bool


class ReviewCheckResponse(BaseModel):
    verdict: Literal["correct", "typo", "form", "wrong"]
    expected: str
    auto_rating: int
    intervals: dict[int, int]


class ReviewGradeRequest(BaseModel):
    rating: int = Field(ge=1, le=4)
    auto_rating: int = Field(ge=1, le=4)
    overridden: bool
    typed: str = Field(max_length=200)
    prompt_kind: PromptKind
    prompt_index: int = Field(ge=0)
    verdict: Literal["correct", "typo", "form", "wrong", "skipped"]
    hint_used: bool
    response_ms: int = Field(ge=0)
    expected_due_at: datetime | None


class ReviewGradeResponse(BaseModel):
    srs_due_at: datetime
    srs_state: str


class ReviewUndoResponse(BaseModel):
    card_id: int


class AppSettingsPayload(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    timezone: str = Field(max_length=64)
    reminder_hour: int = Field(ge=0, le=23)
    reminder_anchor: str | None = Field(max_length=255)
    new_per_day: int = Field(ge=0, le=100)
    reviews_per_day: int = Field(ge=0, le=1000)
    desired_retention: float = Field(ge=0.7, le=0.97)
    learn_threshold: int = Field(ge=0, le=10)
    speaking_enabled: bool

    @field_validator("timezone")
    @classmethod
    def _timezone_exists(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
            raise ValueError(f"unknown timezone {value!r}") from exc
        return value


class AppSettingsResponse(AppSettingsPayload):
    tts_enabled: bool  # read-only: YANDEX_TTS_API_KEY or GOOGLE_TTS_API_KEY is set


class SpeakingCategoryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    category: str
    label: str
    count: int


class SpeakingSessionRowResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    recorded_at: datetime
    kind: str
    duration_seconds: int
    topic: str | None
    filler_count: int
    fix_count: int


class SpeakingStatsResponse(BaseModel):
    """The last 30 days of speaking practice and the latest recordings."""

    model_config = ConfigDict(from_attributes=True)

    recordings: int
    minutes: int
    filler_rate: float | None
    filler_rate_prev: float | None  # the 30 days before, for the trend
    words_used: int
    words_total: int
    categories: list[SpeakingCategoryResponse]
    sessions: list[SpeakingSessionRowResponse]


class SpeakingIssueResponse(BaseModel):
    id: int
    session_id: int
    recorded_at: datetime
    category: str
    label: str
    wrong: str | None
    right: str | None
    why: str


class SpeakingWordResponse(BaseModel):
    word: str
    used: bool


class SpeakingSessionDetailResponse(BaseModel):
    id: int
    recorded_at: datetime
    kind: str
    duration_seconds: int
    topic: str | None
    words: list[SpeakingWordResponse]
    transcript: str
    filler_count: int
    natural_version: str | None
    next_time: str
    focus_check: str | None
    issues: list[SpeakingIssueResponse]
