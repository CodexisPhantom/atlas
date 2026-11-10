# @atlas/privacy

**Local, reversible** pseudonymization of mail bodies before they are sent to an LLM.
The core is rule-based (no model), ~0.2 ms per mail, a few MB of RAM: runs on a 1 CPU / 2 GB server.

## What the LLM sees

```
Bonjour Monsieur <PERSON_1_LASTNAME>,
Suite à notre appel, voici mes coordonnées : <PHONE_1> ou <PHONE_2>.
Mon IBAN est <IBAN_1> et mon numéro AVS <AVS_1>.
J'habite <ADDRESS_1>.
Mon identifiant est <SECRET_1> et le mot de passe : <SECRET_2>
Lien de réinitialisation : https://app.exemple.ch/reset?token=<SECRET_4>
Vous pouvez aussi écrire à <EMAIL_1>@exemple.ch, ma collègue <PERSON_2_FIRSTNAME> s'en occupe.
Cordialement,
<PERSON_3>
```

The quoted history ("Le … a écrit :", `>`) and mobile signatures are removed before detection.

## Pipeline

| Step | File | Cost |
|---|---|---|
| 1. Cleaning (HTML, quotes, signatures) | `clean.ts` | ~0 |
| 2. Rules + checksums (IBAN mod 97, Luhn, AVS, NIR, CH/FR/intl phones, secrets, API tokens, URLs with tokens, addresses, birth dates, IP) | `detectors.ts`, `validators.ts` | ~0 |
| 3. Names: From/To/Cc headers, e-mail addresses in the body, greetings ("Bonjour Marie", "Mme Martin"), closings ("Cordialement,\nPaul Durand") | `names.ts` | ~0 |
| 4. Consistent placeholders per thread | `vault.ts` | ~0 |
| 5. Restoration + draft check | `restore.ts` | ~0 |

### Numbers typed "any way" (`numbers.ts`)

We do not look for a format. We look for a **run of digits** whatever the separators, then classify it:

1. **Shape**: `756` + 13 digits → AVS (even if the checksum is wrong), `00`/`+` → phone, 10 digits starting with 0 → phone, `4176…` without `+` → phone, 13–19 digits → card…
2. **Context**: "avs", "tel", "natel", "iban", "carte", "cvv"… just before → the number is masked even if incomplete or wrong (`avs: 76529471825`, `cvv 123`).
3. **Safety net**: any unidentified run of **7 digits or more** becomes `<NUMBER_n>` (`minDigitsForNumber`). Pseudonymization is reversible, so masking too much costs nothing.
4. **Dates, times, amounts and percentages** are set aside first (no false positives on `09.11.2026`, `14h30`, `CHF 1'250'000.50`).

Covered by `src/sloppy.test.ts`: `0041076 123 45 67`, `761234567`, `0 7 6 1 2 3 4 5 6 7`, `756-9217-0769-85`, `ch9300762011623852957`, `CH 93 00 76 20 11…`, `mdp Tr0ub4dor&3`, `mon code c'est 4821`…

E-mail addresses are **not** masked by default (`EMAIL: false`), with one exception: a local part that carries a person name (`marie.dupont@exemple.ch`) becomes `<EMAIL_1>@exemple.ch`, because it would give the masked name away. Role mailboxes (`info@`, `no.reply@`) and company display names (`Swisscom AG`) are not treated as persons. Everything is configurable with `entities`.

### Hardening

- **Unicode spaces** (no-break, narrow, thin) become plain spaces and invisible characters are removed before detection, so `079 123 45 67` typed with no-break spaces is one number.
- **Thread memory**: every person seen in a thread is kept in the vault with its name parts and searched in the later mails, even without a header or a greeting.
- **Placeholder injection**: placeholder-shaped text typed by a sender (`<IBAN_1>`) is replaced by `[placeholder removed]`, so `restore` can never put a real value of the thread in its place.
- **Restore**: `[PERSON_1]`, `<person_1>`, `\<PERSON_1\>` and `&lt;PERSON_1&gt;` are restored. A placeholder without brackets (`PHONE_1`) is reported in `unknown` and `ok` is `false`.
- **Untrusted input**: the body is cut at 200 000 characters and the patterns are linear in time (covered by a test with hostile inputs).

## Integration in Atlas

```ts
import {
  Vault, pseudonymize, pseudonymizeAddress, restore,
  PRIVACY_RULES, UNTRUSTED_RULES, wrapEmail, openRedactionDetector,
} from "@atlas/privacy";
import { decryptSecret, encryptSecret } from "@atlas/db/secret";

// Vault sealed with the app ENCRYPTION_KEY; the AAD binds it to its thread row.
const aad = (threadId: string) => `mail_threads:${threadId}:vault`;
const openVault = (t: { id: string; vault: string | null }) =>
  t.vault ? Vault.fromJSON(JSON.parse(decryptSecret(t.vault, key, aad(t.id)))) : new Vault();
const sealVault = (id: string, v: Vault) => encryptSecret(JSON.stringify(v.toJSON()), key, aad(id));

// 1) When a mail arrives (queue worker)
async function onIncomingMail(mail: Mail) {
  const thread = await db.threads.get(mail.threadId);
  const vault = openVault(thread);

  const { text } = await pseudonymize(
    { body: mail.html ?? mail.text, isHtml: !!mail.html, from: mail.from, to: mail.to, cc: mail.cc },
    vault,
  );

  await db.mails.update(mail.id, { safeBody: text }); // reused for triage, reply, chat
  await db.threads.update(thread.id, { vault: sealVault(thread.id, vault) });
}

// 2) Draft generation
async function draftReply(mail: Mail) {
  const vault = openVault(await db.threads.get(mail.threadId));
  const from = pseudonymizeAddress(mail.from, vault);

  const answer = await llm.chat({
    system: `${PRIVACY_RULES}\n\n${UNTRUSTED_RULES}\n\nWrite a reply in French.`,
    user: wrapEmail(mail.safeBody, { from, subject: mail.subject }),
  });

  const { text, ok, unknown } = restore(answer, vault);
  if (!ok) throw new Error(`Placeholders invented by the model: ${unknown.join(", ")}`); // regenerate
  await db.drafts.create({ mailId: mail.id, body: text, status: "pending_approval" });
}
```

The vault is **stored per thread, encrypted** (`mail_threads.vault`). There is no separate vault key: `Vault.toJSON()` output is sealed with `encryptSecret` / `decryptSecret` from `@atlas/db/secret` and the app's `ENCRYPTION_KEY`, the same as other secrets in the app. The key comes from an environment variable, never from the database.

The real implementation is `packages/api/src/mail/triage.ts`. It is driven by the env vars `MAIL_AI_CONTENT` (`headers` by default: the model sees no body at all), `PRIVACY_OPENREDACTION`, `PRIVACY_NULLPII`, `PRIVACY_ENTITIES` and `PRIVACY_BODY_CHARS`.

### OpenRedaction (optional extra detector)

`extraDetectors: [openRedactionDetector()]` adds [`@openredaction/core`](https://www.npmjs.com/package/@openredaction/core), loaded lazily on first use. Only its detections are used (type and offsets); its own random markers are ignored so the vault keeps placeholders stable. An allowlist maps API keys and tokens, crypto wallets (`SECRET`), IPv6 and MAC addresses (`IP`), license plates (`NUMBER`) and dates of birth (`BIRTHDATE`). Its NAME, phone, date, ZIP and number patterns are dropped: they are noisy and clash with the protected dates, amounts and times. `bun run test:openredaction` reruns the suite with the detector plugged into every test.

For **triage**, send only the pseudonymized sender, the subject and the first ~500 characters of `safeBody`.

### nullpii (optional extra detector)

`extraDetectors: [nullPiiDetector({ modelDir, minScore })]` adds [`nullpii`](https://www.npmjs.com/package/nullpii), a fine-tuned GLiNER model. It finds what the rules cannot: names in free text ("j'ai vu Sophie hier"), plus addresses, URLs, IPs, secrets, account and ID numbers. Dates, organizations, occupations and similar labels are dropped. Spans under `minScore` (default 0.5) are dropped. Only type and offsets are used, and each nullpii session is destroyed right after the call.

Caveats: the first use downloads a 1.2 GB model (to `~/.cache/nullpii`, or `modelDir`), it needs a lot of RAM, and a desktop CPU takes about 0.4 s per 2000 characters. The package is pre-1.0 with a single maintainer. It is an optional dependency (`bun install --omit=optional` skips it): if it is missing, the detector throws a readable error (triage fails for that thread, nothing is sent unmasked). Whether `onnxruntime-node` loads under Bun is not verified.

To enable: if the optional packages were skipped, run `bun add --optional nullpii onnxruntime-node` in `packages/privacy` (Linux x64: set `ONNXRUNTIME_NODE_INSTALL=skip` first, to avoid the CUDA download), then set `PRIVACY_NULLPII=true` (and optionally `PRIVACY_NULLPII_MODEL_DIR`, `PRIVACY_NULLPII_MIN_SCORE`) with `MAIL_AI_CONTENT=pseudonymized`.

## Limits

- A name without a trigger ("j'ai vu Sophie hier") is not detected. For more coverage on a stronger machine, plug a model in via `extraDetectors`, for example GLiNER2-PII behind a small HTTP service:
  ```ts
  pseudonymize(input, vault, {
    extraDetectors: [async (text) => (await fetch("http://ner:8000", { method: "POST", body: text })).json()],
  });
  ```
- Postal addresses are detected by heuristic (FR/CH/DE street types + NPA, the Swiss postal code).
- This is **pseudonymization**, not anonymization: under GDPR and the Swiss FADP, it is still personal data. Also use an LLM provider that does not retain data and has a data processing agreement (DPA).

## Tests

```
bun test packages/privacy
```
