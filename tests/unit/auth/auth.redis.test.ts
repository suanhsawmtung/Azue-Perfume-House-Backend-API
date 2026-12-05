const records = new Map<string, Record<string, string>>();
const expirations = new Map<string, number>();

jest.mock("../../../src/config/redis", () => ({
  __esModule: true,
  default: {
    hGetAll: jest.fn(async (key: string) => records.get(key) || {}),
    del: jest.fn(async (key: string) => Number(records.delete(key))),
    multi: jest.fn(() => {
      let key = "";
      let value: Record<string, string> = {};
      let ttl = 0;
      const chain = {
        hSet: (nextKey: string, nextValue: Record<string, string>) => {
          key = nextKey;
          value = nextValue;
          return chain;
        },
        expire: (_nextKey: string, seconds: number) => {
          ttl = seconds;
          return chain;
        },
        exec: async () => {
          records.set(key, { ...value });
          expirations.set(key, ttl);
          return [];
        },
      };
      return chain;
    }),
    eval: jest.fn(async (script: string, options: { keys: string[]; arguments: string[] }) => {
      const key = options.keys[0]!;
      const record = records.get(key);
      if (!record) return 0;
      if (script.includes("HINCRBY")) {
        const attempts = Number(record.attempts || "0") + 1;
        record.attempts = String(attempts);
        if (attempts >= Number(options.arguments[0])) records.delete(key);
        return attempts;
      }
      if (Number(record.expiresAtMs) < Number(options.arguments[2])) return -1;
      if (record.token !== options.arguments[0]) return 0;
      if (options.arguments[1] === "verify") {
        if (record.verifiedAt) return 0;
        record.verifiedAt = options.arguments[3]!;
        return 1;
      }
      if (options.arguments[1] === "consume" && !record.verifiedAt) return 0;
      records.delete(key);
      return 1;
    }),
  },
}));

import {
  atomicallyConsumeEmailVerificationOtp,
  atomicallyConsumeOtp,
  atomicallyVerifyOtp,
  getOtpByEmail,
  getOtpKey,
  isOtpExpired,
  MAX_OTP_ATTEMPTS,
  recordOtpFailure,
  refreshOrCreateOtp,
} from "../../../src/services/auth/auth.helpers";
import { OtpType } from "../../../src/types/otp";

describe("Redis OTP storage", () => {
  beforeEach(() => {
    records.clear();
    expirations.clear();
  });

  it("stores OTPs with purpose-specific keys and replaces only the same purpose", async () => {
    const first = await refreshOrCreateOtp({ email: " User@Example.com ", type: OtpType.VERIFY_EMAIL });
    const second = await refreshOrCreateOtp({ email: "user@example.com", type: OtpType.VERIFY_EMAIL });
    const reset = await refreshOrCreateOtp({ email: "user@example.com", type: OtpType.RESET_PASSWORD });

    expect(records.has(getOtpKey("user@example.com", OtpType.VERIFY_EMAIL))).toBe(true);
    expect((await getOtpByEmail({ email: "user@example.com", type: OtpType.VERIFY_EMAIL }))?.token).toBe(second.result.token);
    expect((await getOtpByEmail({ email: "user@example.com", type: OtpType.RESET_PASSWORD }))?.token).toBe(reset.result.token);
    expect(first.result.token).not.toBe(second.result.token);
    expect(new Date(second.result.expiresAt).getTime()).toBeGreaterThan(
      new Date(first.result.expiresAt).getTime(),
    );
    const verifyKey = getOtpKey("user@example.com", OtpType.VERIFY_EMAIL);
    expect(expirations.get(verifyKey)).toBeGreaterThanOrEqual(419);
    expect(expirations.get(verifyKey)).toBeLessThanOrEqual(421);
    expect(new Date(second.result.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("atomically verifies and consumes an OTP so concurrent consumers cannot replay it", async () => {
    const { result } = await refreshOrCreateOtp({ email: "user@example.com", type: OtpType.VERIFY_EMAIL });
    const outcomes = await Promise.all([
      atomicallyConsumeEmailVerificationOtp({ email: result.email, type: result.type, token: result.token }),
      atomicallyConsumeEmailVerificationOtp({ email: result.email, type: result.type, token: result.token }),
    ]);
    expect(outcomes.sort()).toEqual([0, 1]);
    expect(await getOtpByEmail({ email: result.email, type: result.type })).toBeNull();
  });

  it("keeps reset verification state and consumes it only once", async () => {
    const { result } = await refreshOrCreateOtp({ email: "user@example.com", type: OtpType.RESET_PASSWORD });
    expect(await atomicallyVerifyOtp({ email: result.email, type: result.type, token: result.token })).toBe(1);
    expect(await atomicallyVerifyOtp({ email: result.email, type: result.type, token: result.token })).toBe(0);
    expect(await atomicallyConsumeOtp({ email: result.email, type: result.type, token: result.token })).toBe(1);
    expect(await atomicallyConsumeOtp({ email: result.email, type: result.type, token: result.token })).toBe(0);
  });

  it("distinguishes a missing OTP from an existing expired OTP", async () => {
    expect(await getOtpByEmail({ email: "missing@example.com", type: OtpType.VERIFY_EMAIL })).toBeNull();
    const { result } = await refreshOrCreateOtp({ email: "expired@example.com", type: OtpType.VERIFY_EMAIL });
    const key = getOtpKey(result.email, result.type);
    const record = records.get(key)!;
    record.expiresAt = new Date(Date.now() - 1).toISOString();
    record.expiresAtMs = String(Date.now() - 1);
    expect(isOtpExpired(record.expiresAt, Date.now())).toBe(true);
    expect(await atomicallyVerifyOtp({ email: result.email, type: result.type, token: result.token })).toBe(-1);
  });

  it("deletes OTP state after the maximum failed attempts", async () => {
    await refreshOrCreateOtp({ email: "user@example.com", type: OtpType.VERIFY_EMAIL });
    for (let attempt = 1; attempt < MAX_OTP_ATTEMPTS; attempt++) {
      await expect(recordOtpFailure({ email: "user@example.com", type: OtpType.VERIFY_EMAIL })).resolves.toBe(false);
    }
    await expect(recordOtpFailure({ email: "user@example.com", type: OtpType.VERIFY_EMAIL })).resolves.toBe(true);
    expect(await getOtpByEmail({ email: "user@example.com", type: OtpType.VERIFY_EMAIL })).toBeNull();
  });
});
