import { env } from "../../config/env";
import { errorCode } from "../../config/error-code";
import redisClient from "../../config/redis";
import { compareHashed, hash } from "../../lib/hash";
import { prisma } from "../../lib/prisma";
import { generateOTP, generateToken } from "../../lib/unique-key-generator";
import { OtpRecord, OtpType } from "../../types/otp";
import { SafeUserT } from "../../types/user";
import { createError } from "../../utils/common";
import { userOmit } from "../user/user.helpers";

export const OTP_VALIDITY_SECONDS = 2 * 60;
export const MAX_OTP_ATTEMPTS = 5;

const normalizeEmail = (email: string) => email.trim().toLowerCase();
export const getOtpKey = (email: string, type: OtpType) =>
  `otp:${type}:${normalizeEmail(email)}`;

export const isOtpMatched = async (otp: string, hashedOtp: string) => {
  if (env.demoMode && otp === "123456") return true;
  return await compareHashed(otp, hashedOtp);
};

export const isOtpExpired = (
  expiresAt: string | Date,
  now = Date.now(),
): boolean => new Date(expiresAt).getTime() < now;

export interface IRefreshOrCreateOtpResponse {
  otp: string;
  result: OtpRecord;
}

const recordFromHash = (record: Record<string, string>): OtpRecord | null => {
  if (
    !record.email ||
    !record.otp ||
    !record.token ||
    !record.type ||
    !record.expiresAt
  )
    return null;
  return {
    email: record.email,
    otp: record.otp,
    token: record.token,
    type: record.type as OtpType,
    verifiedAt: record.verifiedAt || null,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt || "",
    attempts: record.attempts || "0",
  };
};

export const getOtpByEmail = async ({
  email,
  type,
}: {
  email: string;
  type: OtpType;
}): Promise<OtpRecord | null> =>
  recordFromHash(await redisClient.hGetAll(getOtpKey(email, type)));

export const refreshOrCreateOtp = async ({
  email,
  type,
  verifiedAt = null,
}: {
  email: string;
  type: OtpType;
  verifiedAt?: Date | null;
}): Promise<IRefreshOrCreateOtpResponse> => {
  const normalizedEmail = normalizeEmail(email);
  const otp = generateOTP().toString();
  const token = generateToken();
  const expiresAt = new Date(
    Date.now() + OTP_VALIDITY_SECONDS * 1000,
  ).toISOString();
  const record = {
    email: normalizedEmail,
    otp: await hash(otp),
    token,
    type,
    verifiedAt: verifiedAt?.toISOString() || "",
    expiresAt,
    expiresAtMs: String(new Date(expiresAt).getTime()),
    createdAt: new Date().toISOString(),
    attempts: "0",
  };
  const key = getOtpKey(normalizedEmail, type);
  const retentionExpiresAt =
    new Date(expiresAt).getTime() + env.otpRedisRetentionSeconds * 1000;
  const ttlSeconds = Math.max(
    1,
    Math.ceil((retentionExpiresAt - Date.now()) / 1000),
  );
  await redisClient.multi().hSet(key, record).expire(key, ttlSeconds).exec();
  return {
    otp,
    result: { ...record, verifiedAt: verifiedAt?.toISOString() || null },
  };
};

export const deleteOtp = async ({
  email,
  type,
}: {
  email: string;
  type: OtpType;
}): Promise<OtpRecord | null> => {
  const record = await getOtpByEmail({ email, type });
  await redisClient.del(getOtpKey(email, type));
  return record;
};

const transitionOtp = async ({
  email,
  type,
  token,
  action,
}: {
  email: string;
  type: OtpType;
  token: string;
  action: "verify" | "consume" | "delete";
}): Promise<number> => {
  const script = `
    if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
    local expiresAtMs = redis.call("HGET", KEYS[1], "expiresAtMs")
    if not expiresAtMs or tonumber(expiresAtMs) < tonumber(ARGV[3]) then return -1 end
    if redis.call("HGET", KEYS[1], "token") ~= ARGV[1] then return 0 end
    if ARGV[2] == "verify" then
      if redis.call("HGET", KEYS[1], "verifiedAt") ~= "" then return 0 end
      redis.call("HSET", KEYS[1], "verifiedAt", ARGV[4])
      return 1
    end
    if ARGV[2] == "consume" and redis.call("HGET", KEYS[1], "verifiedAt") == "" then return 0 end
    redis.call("DEL", KEYS[1])
    return 1
  `;
  const result = await redisClient.eval(script, {
    keys: [getOtpKey(email, type)],
    arguments: [token, action, String(Date.now()), new Date().toISOString()],
  });
  return Number(result);
};

export const atomicallyVerifyOtp = (params: {
  email: string;
  type: OtpType;
  token: string;
}) => transitionOtp({ ...params, action: "verify" });

export const atomicallyConsumeOtp = (params: {
  email: string;
  type: OtpType;
  token: string;
}) => transitionOtp({ ...params, action: "consume" });

export const atomicallyConsumeEmailVerificationOtp = (params: {
  email: string;
  type: OtpType;
  token: string;
}) => transitionOtp({ ...params, action: "delete" });

export const recordOtpFailure = async ({
  email,
  type,
}: {
  email: string;
  type: OtpType;
}) => {
  const result = await redisClient.eval(
    `
    if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
    local attempts = redis.call("HINCRBY", KEYS[1], "attempts", 1)
    if attempts >= tonumber(ARGV[1]) then redis.call("DEL", KEYS[1]) end
    return attempts
  `,
    { keys: [getOtpKey(email, type)], arguments: [String(MAX_OTP_ATTEMPTS)] },
  );
  return Number(result) >= MAX_OTP_ATTEMPTS;
};

export const userNotExistsError = (): Error =>
  createError({
    message: "This user does not exist.",
    status: 404,
    code: errorCode.userNotFound,
  });
export const verifiedUserAlreadyExistsError = (): Error =>
  createError({
    message: "This email address has already been registered.",
    status: 409,
    code: errorCode.userAlreadyExists,
  });
export const userNotVerifiedError = (): Error =>
  createError({
    message: "This user is not verified. Please verify your email first.",
    status: 403,
    code: errorCode.userNotVerified,
  });
export const otpNotExistError = (): Error =>
  createError({
    message: "OTP does not exist for this email address.",
    status: 400,
    code: errorCode.otpNotExist,
  });
export const otpNotVerifiedError = (): Error =>
  createError({
    message: "OTP is not verified.",
    status: 400,
    code: errorCode.otpNotVerified,
  });
export const invalidTokenError = (): Error =>
  createError({
    message: "Invalid token!",
    status: 400,
    code: errorCode.invalidToken,
  });
export const unmatchedOtpError = (): Error =>
  createError({
    message: "Otp is incorrect!",
    status: 400,
    code: errorCode.invalidOrWrongOtp,
  });
export const expiredOtpError = (): Error =>
  createError({
    message: "Otp is expired!",
    status: 400,
    code: errorCode.expiredOtp,
  });
export const otpAttemptLimitExceededError = (): Error =>
  createError({
    message: "OTP verification attempts exceeded.",
    status: 400,
    code: errorCode.otpErrorCountLimitExceeded,
  });
export const invalidPasswordError = (): Error =>
  createError({
    message: "Invalid password!",
    status: 400,
    code: errorCode.invalidPassword,
  });
export const unauthenticatedError = (): Error =>
  createError({
    message: "You are not an authenticated user.",
    status: 401,
    code: errorCode.unauthenticated,
  });
export const invalidRefreshTokenError = (): Error =>
  createError({
    message: "Refresh Token is invalid.",
    status: 400,
    code: errorCode.attack,
  });
export const retryAndLogoutError = (): Error =>
  createError({
    message: "You are not an authenticated user.",
    status: 401,
    code: errorCode.retryAndLogout,
  });
export const invalidGoogleProfileError = (): Error =>
  createError({
    message: "Invalid Google profile!",
    status: 400,
    code: errorCode.invalidGoogleProfile,
  });
export const findUserByGoogleId = async (
  googleId: string,
): Promise<SafeUserT | null> =>
  (await prisma.user.findUnique({
    where: { googleId },
    omit: userOmit,
  })) as SafeUserT | null;
