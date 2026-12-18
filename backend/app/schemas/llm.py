from __future__ import annotations

import json
import re
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    field_validator,
    model_validator,
)

from app.models.card import EntryType, SourceLanguage

CYRILLIC_PATTERN = re.compile(r"[А-Яа-яЁё]")
WHITESPACE_PATTERN = re.compile(r"\s+")
ENGLISH_WORD_PATTERN = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?")
CANONICAL_STOPWORDS = {
    "a",
    "an",
    "and",
    "for",
    "in",
    "of",
    "on",
    "or",
    "the",
    "to",
    "with",
}


def _normalize_whitespace(value: str) -> str:
    return WHITESPACE_PATTERN.sub(" ", value.strip())


def _ensure_non_cyrillic(value: str, field_name: str) -> str:
    normalized = _normalize_whitespace(value)
    if not normalized:
        raise ValueError(f"{field_name} must not be empty")
    if CYRILLIC_PATTERN.search(normalized):
        raise ValueError(f"{field_name} must be English-only")
    return normalized


def _ensure_contains_cyrillic(value: str) -> str:
    normalized = _normalize_whitespace(value)
    if not normalized:
        raise ValueError("translation variants must not be empty")
    if not CYRILLIC_PATTERN.search(normalized):
        raise ValueError("translation variants must contain Russian text")
    return normalized


def _extract_english_tokens(value: str) -> set[str]:
    return {match.group(0).casefold() for match in ENGLISH_WORD_PATTERN.finditer(value)}


def _tokens_related(lhs: str, rhs: str) -> bool:
    if lhs == rhs:
        return True

    common_prefix_len = 0
    while (
        common_prefix_len < len(lhs)
        and common_prefix_len < len(rhs)
        and lhs[common_prefix_len] == rhs[common_prefix_len]
    ):
        common_prefix_len += 1

    return common_prefix_len >= 4


def _example_references_canonical(example: str, canonical_tokens: set[str]) -> bool:
    example_tokens = _extract_english_tokens(example)
    return any(
        _tokens_related(example_token, canonical_token)
        for example_token in example_tokens
        for canonical_token in canonical_tokens
    )


class WordFamilyItem(BaseModel):
    word: str
    part_of_speech: str
    translation: str

    model_config = ConfigDict(extra="forbid")

    @field_validator("word", "part_of_speech")
    @classmethod
    def validate_english_text(cls, value: str) -> str:
        return _ensure_non_cyrillic(value, "word family item")

    @field_validator("translation")
    @classmethod
    def validate_translation(cls, value: str) -> str:
        return _ensure_contains_cyrillic(value)


class CardChunk(BaseModel):
    text: str
    target: str
    translation: str

    model_config = ConfigDict(extra="forbid")

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        normalized = _ensure_non_cyrillic(value, "chunk text")
        if not 2 <= len(normalized.split()) <= 6:
            raise ValueError("chunk text must contain 2 to 6 words")
        return normalized

    @field_validator("target")
    @classmethod
    def validate_target(cls, value: str) -> str:
        return _ensure_non_cyrillic(value, "chunk target")

    @field_validator("translation")
    @classmethod
    def validate_translation(cls, value: str) -> str:
        return _ensure_contains_cyrillic(value)

    @model_validator(mode="after")
    def validate_target_in_text(self) -> "CardChunk":
        if self.target.casefold() not in self.text.casefold():
            raise ValueError("chunk target must be a substring of chunk text")
        return self


def valid_chunks(value: Any) -> Any:
    # One malformed chunk should not reject an otherwise valid card.
    if not isinstance(value, list):
        return value
    valid: list[CardChunk] = []
    for item in value:
        try:
            valid.append(CardChunk.model_validate(item))
        except ValidationError:
            continue
    return valid[:5]


COMMON_FREQUENCY = 7  # from here on a card gets no common_synonym (see the prompt)
PARTS_OF_SPEECH = frozenset({"noun", "verb", "adjective", "adverb", "interjection"})


class AcceptedLlmResponse(BaseModel):
    accepted: Literal[True]
    source_language: SourceLanguage
    entry_type: EntryType
    canonical_text: str
    transcription: str | None = None
    # Contract semantics: index 0 is the primary Russian translation,
    # remaining items are Russian synonyms/near-synonymous variants.
    translation_variants: list[str] = Field(min_length=2, max_length=3)
    word_family: list[WordFamilyItem] = Field(default_factory=list, max_length=3)
    explanation: str
    examples: list[str] = Field(min_length=1, max_length=3)
    chunks: list[CardChunk] = Field(default_factory=list, max_length=5)
    frequency: int = Field(ge=0, le=10)
    frequency_note: str | None = None
    common_synonym: str | None = None
    british: bool = False  # not stored: a Britishism asks before learning
    part_of_speech: str | None = None

    model_config = ConfigDict(extra="forbid")

    @field_validator("part_of_speech")
    @classmethod
    def normalize_part_of_speech(cls, value: str | None) -> str | None:
        value = (value or "").strip().casefold()
        return value if value in PARTS_OF_SPEECH else None

    @field_validator("common_synonym")
    @classmethod
    def normalize_common_synonym(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = _normalize_whitespace(value)
        if not normalized or CYRILLIC_PATTERN.search(normalized):
            return None
        return normalized

    @field_validator("chunks", mode="before")
    @classmethod
    def drop_invalid_chunks(cls, value: Any) -> Any:
        return valid_chunks(value)

    @field_validator("canonical_text")
    @classmethod
    def validate_canonical_text(cls, value: str) -> str:
        return _ensure_non_cyrillic(value, "canonical_text")

    @field_validator("explanation")
    @classmethod
    def validate_explanation(cls, value: str) -> str:
        return _ensure_non_cyrillic(value, "explanation")

    @field_validator("examples")
    @classmethod
    def validate_examples(cls, value: list[str]) -> list[str]:
        return [_ensure_non_cyrillic(item, "examples") for item in value]

    @field_validator("translation_variants")
    @classmethod
    def validate_translation_variants(cls, value: list[str]) -> list[str]:
        normalized_items = [_ensure_contains_cyrillic(item) for item in value]
        seen: set[str] = set()
        for item in normalized_items:
            key = item.casefold()
            if key in seen:
                raise ValueError("translation variants must be unique")
            seen.add(key)
        return normalized_items

    @field_validator("word_family")
    @classmethod
    def validate_word_family(cls, value: list[WordFamilyItem]) -> list[WordFamilyItem]:
        # Duplicates are model noise; drop them instead of rejecting the whole card.
        seen: set[str] = set()
        unique: list[WordFamilyItem] = []
        for item in value:
            key = item.word.casefold()
            if key not in seen:
                seen.add(key)
                unique.append(item)
        return unique

    @field_validator("transcription", "frequency_note")
    @classmethod
    def normalize_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = _normalize_whitespace(value)
        return normalized or None

    @model_validator(mode="after")
    def validate_contract_semantics(self) -> "AcceptedLlmResponse":
        canonical_text_casefolded = self.canonical_text.casefold()
        if self.common_synonym and self.common_synonym.casefold() == canonical_text_casefolded:
            self.common_synonym = None
        # The prompt rule, enforced: a common word needs no "more common" synonym (Haiku often
        # adds one anyway, recognize -> identify); a Britishism keeps its American equivalent.
        if self.frequency >= COMMON_FREQUENCY and not self.british:
            self.common_synonym = None
        self.word_family = [
            item for item in self.word_family if item.word.casefold() != canonical_text_casefolded
        ]
        if self.entry_type != EntryType.WORD:
            self.part_of_speech = None

        if self.entry_type in {
            EntryType.WORD,
            EntryType.PHRASAL_VERB,
        } and canonical_text_casefolded.startswith("to "):
            raise ValueError("canonical_text for words and phrasal verbs must not start with 'to '")

        raw_canonical_tokens = _extract_english_tokens(self.canonical_text)
        if len(raw_canonical_tokens) < 2:
            return self

        canonical_tokens = {
            token for token in raw_canonical_tokens if token not in CANONICAL_STOPWORDS
        }
        if not canonical_tokens:
            return self

        candidates = [self.examples[0], *(chunk.text for chunk in self.chunks)]
        if not any(_example_references_canonical(text, canonical_tokens) for text in candidates):
            raise ValueError("the example or a chunk must reference canonical_text")

        return self


class RejectedLlmResponse(BaseModel):
    accepted: Literal[False]
    message_for_user: str

    model_config = ConfigDict(extra="forbid")

    @field_validator("message_for_user")
    @classmethod
    def validate_non_empty_text(cls, value: str) -> str:
        normalized = _normalize_whitespace(value)
        if not normalized:
            raise ValueError("value must not be empty")
        return normalized


LlmResponse = AcceptedLlmResponse | RejectedLlmResponse
LLM_RESPONSE_ADAPTER = TypeAdapter(LlmResponse)


def parse_llm_response(payload: str | dict[str, Any]) -> LlmResponse:
    try:
        raw_payload = json.loads(payload) if isinstance(payload, str) else payload
    except json.JSONDecodeError as exc:
        raise ValueError("LLM payload is not valid JSON") from exc

    try:
        return LLM_RESPONSE_ADAPTER.validate_python(raw_payload)
    except Exception as exc:  # pydantic validation errors are normalized for callers
        raise ValueError("LLM payload does not match the contract") from exc
