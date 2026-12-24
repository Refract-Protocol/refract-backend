import { ValidationError } from "./errors";
import {
  divRoundUp,
  formatFixed,
  formatPercent,
  mulByBps,
  mulByScaledRate,
  mulDivRoundUp,
  parseFixed,
} from "./fixed-point";

// The helpers are typed for bigint/string, but untyped callers can still
// pass non-finite numbers at runtime; cast through `any` to simulate that.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nf = (v: number) => v as any;

const NON_FINITE: Array<[string, number]> = [
  ["NaN", NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
];

describe("fixed-point helpers reject non-finite input", () => {
  const cases: Array<[string, (v: number) => unknown]> = [
    ["divRoundUp numerator", (v) => divRoundUp(nf(v), 1n)],
    ["divRoundUp denominator", (v) => divRoundUp(1n, nf(v))],
    ["mulByBps amount", (v) => mulByBps(nf(v), 1n)],
    ["mulByBps bps", (v) => mulByBps(1n, nf(v))],
    ["mulByScaledRate amount", (v) => mulByScaledRate(nf(v), 1n, 1n)],
    ["mulByScaledRate rate", (v) => mulByScaledRate(1n, nf(v), 1n)],
    ["mulByScaledRate scale", (v) => mulByScaledRate(1n, 1n, nf(v))],
    ["mulDivRoundUp amount", (v) => mulDivRoundUp(nf(v), 1n, 1n)],
    ["mulDivRoundUp numerator", (v) => mulDivRoundUp(1n, nf(v), 1n)],
    ["mulDivRoundUp denominator", (v) => mulDivRoundUp(1n, 1n, nf(v))],
    ["formatFixed value", (v) => formatFixed(nf(v))],
    ["formatFixed decimals", (v) => formatFixed(1n, v)],
    ["formatPercent value", (v) => formatPercent(nf(v))],
    ["formatPercent decimals", (v) => formatPercent(1n, v)],
    ["parseFixed number", (v) => parseFixed(nf(v))],
    ["parseFixed string", (v) => parseFixed(String(v))],
  ];

  for (const [label, call] of cases) {
    it.each(NON_FINITE)(`${label}: %s`, (name, value) => {
      expect(() => call(value)).toThrow(ValidationError);
      expect(() => call(value)).toThrow(new RegExp(`must be finite, received ${name.replace("-", "\\-")}$`));
    });
  }

  it("keeps finite inputs working unchanged", () => {
    expect(divRoundUp(10n, 3n)).toBe(4n);
    expect(mulByBps(10_000_000n, 250n)).toBe(250_000n);
    expect(mulByScaledRate(10_000_000n, 5_000n, 10_000n)).toBe(5_000_000n);
    expect(mulDivRoundUp(10n, 1n, 3n)).toBe(4n);
    expect(formatFixed(12_345_678n)).toBe("1.2345678");
    expect(formatFixed(12_345_678n, 2)).toBe("1.23");
    expect(formatPercent(300_000n)).toBe("3.0000");
    expect(parseFixed("1.5")).toBe(15_000_000n);
  });
});
