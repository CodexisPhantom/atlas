import { Vault } from "@atlas/privacy";
import { expect, test } from "bun:test";

import { openChatVault, restoreValue } from "./vault";

test("restoreValue keeps Date instances and restores nested strings", () => {
  const vault = new Vault();
  const phonePlaceholder = vault.placeholderFor("PHONE", "+41 79 123 45 67");
  const date = new Date("2026-12-01T10:00:00.000Z");
  const restored = restoreValue(
    {
      date,
      nested: { when: date },
      list: [date],
      text: `Call ${phonePlaceholder}`,
      count: 2,
      flag: true,
    },
    vault,
  ) as {
    date: unknown;
    nested: { when: unknown };
    list: unknown[];
    text: string;
    count: number;
    flag: boolean;
  };
  expect(restored.date).toBeInstanceOf(Date);
  expect((restored.date as Date).toISOString()).toBe(date.toISOString());
  expect(restored.nested.when).toBeInstanceOf(Date);
  expect(restored.list[0]).toBeInstanceOf(Date);
  expect(restored.text).toBe("Call +41 79 123 45 67");
  expect(restored.count).toBe(2);
  expect(restored.flag).toBe(true);
});

test("openChatVault fails closed when a sealed vault cannot be decrypted", () => {
  const key = new Uint8Array(32).fill(1);
  expect(() => openChatVault("session-1", "not-a-sealed-vault", key)).toThrow();
});
