// Python isoformat omits a zero fraction and otherwise writes six digits.
export function isoFraction(digits: string): string {
  return /[1-9]/.test(digits) ? `.${digits.padEnd(6, "0")}` : "";
}
