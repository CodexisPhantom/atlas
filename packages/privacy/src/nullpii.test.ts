import { describe, expect, test } from "bun:test";
import { nullPiiDetector, pseudonymize, Vault, type EntityType, type NullPiiLike } from "./index";

type Raw = { label: string; score?: number; text: string; at?: number };

/** Fake engine: finds each `text` in the input (or at `at`) and reports it with `label`. */
function fake(raw: Raw[], opts: { throwOn?: boolean } = {}) {
  const destroyed: string[] = [];
  let sanitized = 0;
  const engine: NullPiiLike = {
    async sanitize(text, sessionId = "s") {
      sanitized++;
      if (opts.throwOn) throw new Error("boom");
      const spans = raw.map((r) => {
        const start = r.at ?? text.indexOf(r.text);
        return { start, end: start + r.text.length, label: r.label, score: r.score ?? 0.9, text: r.text };
      });
      return { sessionId, spans };
    },
    destroySession: (id) => void destroyed.push(id),
  };
  let loads = 0;
  const load = async () => (loads++, engine);
  return { load, destroyed, loads: () => loads, sanitized: () => sanitized };
}

const installed = (() => {
  try {
    Bun.resolveSync("nullpii", import.meta.dir);
    return true;
  } catch {
    return false;
  }
})();

const IBAN = "CH93 0076 2011 6238 5295 7";
const CARD = "4111 1111 1111 1111";

describe("nullPii detector", () => {
  test("label mapping", async () => {
    const cases: Array<[string, string, EntityType | undefined]> = [
      ["private_person", "Sophie", "PERSON"],
      ["private_email", "a@b.com", "EMAIL"],
      ["private_phone", "0612345678", "PHONE"],
      ["private_address", "rue X", "ADDRESS"],
      ["private_geolocation", "Lausanne", "ADDRESS"],
      ["private_url", "http://x.io/t", "URL"],
      ["private_ip", "10.0.0.1", "IP"],
      ["private_mac", "00:1A:2B:3C:4D:5E", "IP"],
      ["secret", "hunter2", "SECRET"],
      ["account_number", IBAN, "IBAN"],
      ["account_number", CARD, "CARD"],
      ["account_number", "12345", "NUMBER"],
      ["private_passport", "X1234567", "NUMBER"],
      ["private_driver_license", "D1234567", "NUMBER"],
      ["private_vehicle_id", "AB-123-CD", "NUMBER"],
      ["private_date", "12 mars", undefined],
      ["private_organization", "Acme", undefined],
      ["private_occupation", "dentiste", undefined],
      ["private_demographic", "suisse", undefined],
      ["private_sensitive", "diabete", undefined],
      ["private_title", "Dr", undefined],
    ];
    for (const [label, text, type] of cases) {
      const spans = await nullPiiDetector({ load: fake([{ label, text }]).load })(`x ${text} y`);
      expect(spans.map((s) => s.type)).toEqual(type ? [type] : []);
      if (type) expect(spans[0]).toMatchObject({ start: 2, end: 2 + text.length, value: text });
    }
  });

  test("drops spans below minScore (default 0.5)", async () => {
    const raw = [{ label: "private_person", text: "Sophie", score: 0.4 }];
    expect(await nullPiiDetector({ load: fake(raw).load })("Sophie")).toEqual([]);
    expect(await nullPiiDetector({ load: fake(raw).load, minScore: 0.3 })("Sophie")).toHaveLength(1);
    expect(await nullPiiDetector({ load: fake([{ ...raw[0]!, score: 0.5 }]).load })("Sophie")).toHaveLength(1);
  });

  test("drops spans whose offsets do not match the text", async () => {
    const f = fake([{ label: "private_person", text: "Sophie", at: 0 }]);
    expect(await nullPiiDetector({ load: f.load })("vu Sophie")).toEqual([]);
  });

  test("destroys the session after each call, also when sanitize throws", async () => {
    const ok = fake([]);
    const d = nullPiiDetector({ load: ok.load });
    await d("a");
    expect(ok.destroyed).toHaveLength(1);
    const bad = fake([], { throwOn: true });
    await expect(nullPiiDetector({ load: bad.load })("a")).rejects.toThrow("boom");
    expect(bad.destroyed).toHaveLength(1);
  });

  test("one engine is reused across calls", async () => {
    const f = fake([]);
    const d = nullPiiDetector({ load: f.load });
    await Promise.all([d("a"), d("b")]);
    await d("c");
    expect(f.loads()).toBe(1);
    expect(f.sanitized()).toBe(3);
  });

  test("a failed load is retried on the next call", async () => {
    let n = 0;
    const f = fake([]);
    const d = nullPiiDetector({ load: async () => (n++ ? f.load() : Promise.reject(new Error("nope"))) });
    await expect(d("a")).rejects.toThrow("nope");
    expect(await d("a")).toEqual([]);
  });

  // Only meaningful where "nullpii" is not installed.
  test.skipIf(installed)("a missing module gives a readable error", async () => {
    await expect(nullPiiDetector()("a")).rejects.toThrow(/bun add nullpii onnxruntime-node/);
  });

  test("masks a free-text name the rules miss, through pseudonymize", async () => {
    const text = "j'ai vu Sophie hier";
    const d = nullPiiDetector({ load: fake([{ label: "private_person", text: "Sophie" }]).load });
    expect((await pseudonymize({ body: text }, new Vault())).text).toContain("Sophie");
    const r = await pseudonymize({ body: text }, new Vault(), { extraDetectors: [d] });
    expect(r.text).not.toContain("Sophie");
  });
});
