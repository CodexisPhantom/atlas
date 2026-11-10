// Placeholder ↔ real value mapping table.
// One instance per THREAD: "Marie" stays <PERSON_1> in all mails of the thread.
// Store encrypted (the app seals it with its ENCRYPTION_KEY helper), never sent to the LLM.
import type { EntityType, NamePart, Person } from "./types";
import { normalize, parseName } from "./names";
import { digitsOnly } from "./validators";

export interface VaultData {
  v: 1;
  counters: Partial<Record<EntityType, number>>;
  entries: Array<[placeholder: string, original: string, key: string]>;
  persons: Array<[personKey: string, id: number]>;
}

const DIGIT_TYPES = new Set<EntityType>(["PHONE", "CARD", "AVS", "NIR", "NUMBER"]);

function valueKey(type: EntityType, value: string): string {
  if (DIGIT_TYPES.has(type)) return `${type}|${digitsOnly(value)}`;
  if (type === "IBAN") return `${type}|${value.replace(/\s/g, "").toUpperCase()}`;
  if (type === "SECRET" || type === "URL") return `${type}|${value}`; // case-sensitive
  return `${type}|${normalize(value)}`;
}

export class Vault {
  private byKey = new Map<string, string>();
  private byPlaceholder = new Map<string, string>();
  private counters: Partial<Record<EntityType, number>> = {};
  private personIds = new Map<string, number>();

  private next(type: EntityType): number {
    const n = (this.counters[type] ?? 0) + 1;
    this.counters[type] = n;
    return n;
  }

  placeholderFor(type: EntityType, value: string, person?: { key: string; part: NamePart }): string {
    const key = person ? `PERSON|${person.key}|${person.part}` : valueKey(type, value);
    const existing = this.byKey.get(key);
    if (existing) return existing;

    let placeholder: string;
    if (person) {
      let id = this.personIds.get(person.key);
      if (!id) {
        id = this.next("PERSON");
        this.personIds.set(person.key, id);
      }
      placeholder = person.part === "FULL" ? `<PERSON_${id}>` : `<PERSON_${id}_${person.part}>`;
    } else {
      placeholder = `<${type}_${this.next(type)}>`;
    }
    this.byKey.set(key, placeholder);
    this.byPlaceholder.set(placeholder, value);
    return placeholder;
  }

  /**
   * Registers a person with its name parts. The model may write <PERSON_1_FIRSTNAME> in a reply
   * even when the first name never stood alone in a mail, so the parts must be known up front.
   */
  registerPerson(p: Person): string {
    const full = this.placeholderFor("PERSON", p.full, { key: p.key, part: "FULL" });
    if (p.first) this.placeholderFor("PERSON", p.first, { key: p.key, part: "FIRSTNAME" });
    if (p.last) this.placeholderFor("PERSON", p.last, { key: p.key, part: "LASTNAME" });
    return full;
  }

  /** Persons already seen in the thread: a later mail may name them without any header or greeting. */
  persons(): Person[] {
    const out: Person[] = [];
    for (const key of this.personIds.keys()) {
      const full = this.byPlaceholder.get(this.byKey.get(`PERSON|${key}|FULL`) ?? "");
      if (full) out.push({ ...(parseName(full) ?? { full }), key });
    }
    return out;
  }

  lookup(placeholder: string): string | undefined {
    return this.byPlaceholder.get(placeholder);
  }

  get size() {
    return this.byPlaceholder.size;
  }

  toJSON(): VaultData {
    const keyOf = new Map<string, string>([...this.byKey].map(([k, p]): [string, string] => [p, k]));
    return {
      v: 1,
      counters: { ...this.counters },
      entries: [...this.byPlaceholder].map(([p, o]) => [p, o, keyOf.get(p)!]),
      persons: [...this.personIds],
    };
  }

  static fromJSON(data: VaultData): Vault {
    const v = new Vault();
    v.counters = { ...data.counters };
    for (const [p, o, k] of data.entries) {
      v.byPlaceholder.set(p, o);
      v.byKey.set(k, p);
    }
    for (const [k, id] of data.persons) v.personIds.set(k, id);
    return v;
  }
}
