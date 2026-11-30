import { env, parseDemoMode } from "../../config/env";
import { hash } from "../../lib/hash";
import { isOtpExpired, isOtpMatched } from "./auth.helpers";

describe("demo OTP configuration and matching", () => {
  const originalDemoMode = env.demoMode;

  afterEach(() => {
    env.demoMode = originalDemoMode;
  });

  it("only enables demo mode for the exact string true", () => {
    expect(parseDemoMode("true")).toBe(true);
    expect(parseDemoMode("TRUE")).toBe(false);
    expect(parseDemoMode(" true")).toBe(false);
    expect(parseDemoMode("1")).toBe(false);
    expect(parseDemoMode(undefined)).toBe(false);
  });

  it("accepts the demo OTP when demo mode is enabled", async () => {
    env.demoMode = true;

    await expect(isOtpMatched("123456", "not-a-bcrypt-hash")).resolves.toBe(
      true,
    );
  });

  it("continues accepting a valid generated OTP in demo mode", async () => {
    env.demoMode = true;
    const hashedOtp = await hash("654321");

    await expect(isOtpMatched("654321", hashedOtp)).resolves.toBe(true);
  });

  it("rejects invalid OTPs in demo mode", async () => {
    env.demoMode = true;
    const hashedOtp = await hash("654321");

    await expect(isOtpMatched("000000", hashedOtp)).resolves.toBe(false);
  });

  it("never treats the demo OTP specially when demo mode is disabled", async () => {
    env.demoMode = false;
    const hashedOtp = await hash("654321");

    await expect(isOtpMatched("123456", hashedOtp)).resolves.toBe(false);
    await expect(isOtpMatched("654321", hashedOtp)).resolves.toBe(true);
  });

  it("keeps expired OTPs invalid", () => {
    expect(isOtpExpired(new Date(Date.now() - 3 * 60 * 1000))).toBe(true);
    expect(isOtpExpired(new Date(Date.now() - 60 * 1000))).toBe(false);
  });
});
