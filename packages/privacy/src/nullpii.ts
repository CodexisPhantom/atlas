// Optional extra detector backed by nullpii (a fine-tuned GLiNER PII model).
// It finds free-text names the rules miss ("j'ai vu Sophie hier"). We use only its spans
// (type + offsets); its own sanitized output and vault are ignored, our Vault keeps placeholders stable.
import type { Detector, EntityType, Span } from "./types";
import { digitsOnly, ibanValid, luhn } from "./validators";

/** The part of the nullpii engine we use. Declared here: the package is an optional dependency. */
export interface NullPiiLike {
  warmup?(): Promise<void>;
  sanitize(
    text: string,
    sessionId?: string,
  ): Promise<{ sessionId: string; spans: readonly { start: number; end: number; label: string; score: number; text: string }[] }>;
  destroySession(sessionId: string): void;
}

export interface NullPiiDetectorOptions {
  /** Directory of the model files. Default: nullpii's own cache (~/.cache/nullpii), downloaded on first use. */
  modelDir?: string;
  backend?: "cpu" | "mps" | "cuda" | "auto";
  /** Drop spans below this score (0-1). Default 0.5. */
  minScore?: number;
  /** Engine factory. Tests inject a fake; the default loads the `nullpii` package. */
  load?: () => Promise<NullPiiLike>;
}

const ENABLE_HINT =
  "nullpii is not installed. To enable it, run `bun add nullpii onnxruntime-node` in packages/privacy " +
  "(on Linux x64 set ONNXRUNTIME_NODE_INSTALL=skip first to avoid the CUDA download), or set PRIVACY_NULLPII=false.";

const FIXED: Record<string, EntityType> = {
  private_person: "PERSON",
  private_email: "EMAIL",
  private_phone: "PHONE",
  private_address: "ADDRESS",
  private_geolocation: "ADDRESS",
  private_url: "URL",
  private_ip: "IP",
  private_mac: "IP",
  secret: "SECRET",
  private_passport: "NUMBER",
  private_driver_license: "NUMBER",
  private_vehicle_id: "NUMBER",
};

/** nullpii label -> our type. `undefined`: dropped (dates, organization, occupation, demographic, sensitive, title). */
export function nullPiiType(label: string, value: string): EntityType | undefined {
  if (label === "account_number") {
    return ibanValid(value) ? "IBAN" : luhn(digitsOnly(value)) ? "CARD" : "NUMBER";
  }
  return FIXED[label];
}

async function defaultLoad(options: NullPiiDetectorOptions): Promise<NullPiiLike> {
  const moduleName = "nullpii"; // in a variable: TypeScript must not resolve the optional package
  let engine: NullPiiLike;
  try {
    const { NullPii } = (await import(moduleName)) as {
      NullPii: new (config: { modelDir?: string; backend?: string }) => NullPiiLike;
    };
    engine = new NullPii({ modelDir: options.modelDir, backend: options.backend });
    await engine.warmup?.();
  } catch (error) {
    const e = error as { code?: string; message?: string };
    if (e?.code === "NULLPII_ORT_NOT_INSTALLED" || e?.code === "ERR_MODULE_NOT_FOUND" || /cannot find (module|package)/i.test(e?.message ?? "")) {
      throw new Error(ENABLE_HINT, { cause: error });
    }
    throw error;
  }
  return engine;
}

/** Spans for `pseudonymize(..., { extraDetectors: [nullPiiDetector()] })`. One engine, loaded on first use. */
export function nullPiiDetector(options: NullPiiDetectorOptions = {}): Detector {
  const min = options.minScore ?? 0.5;
  let engine: Promise<NullPiiLike> | undefined;

  return async (text) => {
    // A failed load is not cached, so installing the package does not need a restart.
    const loading = (engine ??= (options.load ?? (() => defaultLoad(options)))());
    let nullPii: NullPiiLike;
    try {
      nullPii = await loading;
    } catch (error) {
      if (engine === loading) engine = undefined;
      throw error;
    }
    // Our own session id, so the vault entry can be destroyed even when sanitize throws.
    const sessionId = crypto.randomUUID();
    try {
      const { spans: found } = await nullPii.sanitize(text, sessionId);
      const spans: Span[] = [];
      for (const s of found) {
        const type = nullPiiType(s.label, s.text);
        if (!type || s.score < min || text.slice(s.start, s.end) !== s.text) continue;
        spans.push({ start: s.start, end: s.end, type, value: s.text });
      }
      return spans;
    } finally {
      nullPii.destroySession(sessionId);
    }
  };
}
