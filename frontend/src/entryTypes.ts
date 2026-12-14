import type { Card, EntryType } from "./api/types";

export const ENTRY_TYPES: { value: EntryType; label: string; description: string; example: string }[] = [
  { value: "word", label: "Word", description: "A single word", example: "reluctant" },
  {
    value: "phrasal_verb",
    label: "Phrasal verb",
    description: "A verb plus a particle; the meaning changes",
    example: "give up",
  },
  {
    value: "collocation",
    label: "Collocation",
    description: "Words that usually go together, including verb plus preposition",
    example: "make a decision, depend on",
  },
  {
    value: "idiom",
    label: "Idiom",
    description: "The meaning does not follow from the words",
    example: "kick the bucket",
  },
  { value: "proverb", label: "Proverb", description: "A proverb or saying", example: "better late than never" },
  {
    value: "expression",
    label: "Phrase",
    description: "Any other stable phrase: linking phrases, fixed pairs",
    example: "by the way, back and forth",
  },
];

export function entryTypeLabel(type: EntryType): string {
  return ENTRY_TYPES.find((t) => t.value === type)?.label ?? type;
}

// One label per card: the part of speech for a single word, the entry type for a phrase.
export function cardTypeLabel(card: Pick<Card, "entry_type" | "part_of_speech">): string {
  const pos = card.entry_type === "word" ? card.part_of_speech : null;
  return pos ? pos[0].toUpperCase() + pos.slice(1) : entryTypeLabel(card.entry_type);
}
