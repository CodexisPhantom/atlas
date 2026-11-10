export type EntityType =
  | "PERSON"
  | "EMAIL"
  | "PHONE"
  | "IBAN"
  | "CARD"
  | "AVS" // Swiss AVS number (756.xxxx.xxxx.xx)
  | "NIR" // French social security number
  | "SECRET" // passwords, codes, tokens, API keys
  | "URL" // URLs containing tokens
  | "IP"
  | "ADDRESS"
  | "BIRTHDATE"
  | "NUMBER"; // long unidentified digit run (masked as a precaution)

/** Every entity type, for the placeholder patterns. */
export const ENTITY_TYPES = [
  "PERSON", "EMAIL", "PHONE", "IBAN", "CARD", "AVS", "NIR", "SECRET", "URL", "IP", "ADDRESS", "BIRTHDATE", "NUMBER",
] as const satisfies readonly EntityType[];

export type NamePart = "FULL" | "FIRSTNAME" | "LASTNAME";

export interface Span {
  start: number;
  end: number;
  type: EntityType;
  value: string;
  /** For PERSON: person id + name part. */
  person?: { key: string; part: NamePart };
  /** Reserved span left as is (e.g. URL without token). */
  keep?: boolean;
}

export interface Address {
  name?: string;
  email: string;
}

export interface Person {
  /** Stable key (normalized full name). */
  key: string;
  full: string;
  first?: string;
  last?: string;
}

/** Optional external detector (e.g. GLiNER / spaCy via HTTP). */
export type Detector = (text: string) => Span[] | Promise<Span[]>;
