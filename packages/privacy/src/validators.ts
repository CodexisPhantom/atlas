// Checksum validators: they remove most regex false positives.

export const digitsOnly = (s: string) => s.replace(/\D/g, "");

/** Payment card (Luhn algorithm). */
export function luhn(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** IBAN (ISO 13616, modulo 97). */
export function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const r = s.slice(4) + s.slice(0, 4);
  let m = 0;
  for (const ch of r) {
    const v = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of v) m = (m * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return m === 1;
}

/** Swiss AVS number (EAN-13 starting with 756). */
export function avsValid(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 13 || !d.startsWith("756")) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += (d.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === d.charCodeAt(12) - 48;
}

/** French social security number (NIR + key). Handles Corsica (2A/2B). */
export function nirValid(raw: string): boolean {
  const s = raw.replace(/\s/g, "").toUpperCase();
  if (s.length !== 15) return false;
  const body = s.slice(0, 13);
  const key = Number(s.slice(13));
  let n: bigint;
  if (/^\d{5}2A\d{6}$/.test(body)) n = BigInt(body.replace("2A", "19")) - 1000000n;
  else if (/^\d{5}2B\d{6}$/.test(body)) n = BigInt(body.replace("2B", "18")) - 2000000n;
  else if (/^\d{13}$/.test(body)) n = BigInt(body);
  else return false;
  return 97n - (n % 97n) === BigInt(key);
}

export function ipv4Valid(raw: string): boolean {
  const parts = raw.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}
