import { AuthProvider } from "@prisma/client";
import "dotenv/config";
import jwt from "jsonwebtoken";
import { env } from "../../config/env";
import redisClient from "../../config/redis";
import { UserDto } from "../../dtos/user.dto";
import { compareHashed, hash } from "../../lib/hash";
import { generateJWT, generateToken } from "../../lib/unique-key-generator";
import {
  AuthSession,
  IForgotPasswordData,
  ILoginData,
  IRefreshTokenData,
  IRegistrationData,
  IResendOtpData,
  IVerifyResetOtpData,
} from "../../types/auth";
import { ServiceResponseT } from "../../types/common";
import { SafeUserT } from "../../types/user";
import { EmailService } from "../email/email.service";
import {
  createUserRecord,
  findUserByEmail,
  findUserByEmailWithSensitive,
  findUserById,
  generateUsername,
  updateUserRecord,
} from "../user/user.helpers";
import {
  atomicallyConsumeEmailVerificationOtp,
  atomicallyConsumeOtp,
  atomicallyVerifyOtp,
  expiredOtpError,
  getOtpByEmail,
  invalidPasswordError,
  invalidRefreshTokenError,
  invalidTokenError,
  isOtpMatched,
  isOtpExpired,
  otpNotExistError,
  otpNotVerifiedError,
  otpAttemptLimitExceededError,
  refreshOrCreateOtp,
  retryAndLogoutError,
  unauthenticatedError,
  unmatchedOtpError,
  recordOtpFailure,
  userNotExistsError,
  userNotVerifiedError,
  verifiedUserAlreadyExistsError,
} from "./auth.helpers";
import { OtpType } from "../../types/otp";
import { IAuthService } from "./auth.interface";

export class AuthService implements IAuthService {
  private emailService = new EmailService();

  async register({
    email,
    password,
    firstName,
    lastName,
  }: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
  }): Promise<ServiceResponseT<IRegistrationData>> {
    const user = await findUserByEmail(email);
    if (user && user.emailVerifiedAt) {
      throw verifiedUserAlreadyExistsError();
    }

    if (user && !user.emailVerifiedAt) {
      const { otp, result } = await refreshOrCreateOtp({
        email,
        type: OtpType.VERIFY_EMAIL,
        verifiedAt: new Date(),
      });

      const emailSent = await this.emailService.sendOtpEmail(email, otp);

      return {
        data: {
          email: result.email,
          token: result.token,
        },
        success: true,
        message: emailSent
          ? "OTP sent successfully"
          : "Demo OTP is ready for verification",
      };
    }

    const newUser = await createUserRecord({
      email,
      username: await generateUsername(firstName, lastName),
      firstName,
      lastName,
      password: await hash(password),
    });

    const { otp, result } = await refreshOrCreateOtp({
      email: newUser.email,
      type: OtpType.VERIFY_EMAIL,
      verifiedAt: new Date(),
    });

    const emailSent = await this.emailService.sendOtpEmail(email, otp);

    return {
      data: {
        email: result.email,
        token: result.token,
      },
      success: true,
      message: emailSent
        ? `We sent OTP to ${result.email}`
        : "Demo OTP is ready for verification",
    };
  }

  async verifyUserEmail({
    email,
    otp,
    token,
  }: {
    email: string;
    otp: string;
    token: string;
  }): Promise<ServiceResponseT<ILoginData>> {
    const user = await findUserByEmail(email);
    if (!user) {
      throw userNotExistsError();
    }

    if (user.emailVerifiedAt) {
      throw verifiedUserAlreadyExistsError();
    }

    const otpRow = await getOtpByEmail({ email, type: OtpType.VERIFY_EMAIL });
    if (!otpRow) {
      throw otpNotExistError();
    }

    if (isOtpExpired(otpRow.expiresAt)) {
      throw expiredOtpError();
    }

    const isTokenInvalid = token !== otpRow.token;
    if (isTokenInvalid) {
      throw invalidTokenError();
    }

    const isMatched = await isOtpMatched(otp, otpRow.otp);

    if (!isMatched) {
      if (await recordOtpFailure({ email, type: OtpType.VERIFY_EMAIL })) {
        throw otpAttemptLimitExceededError();
      }
      throw unmatchedOtpError();
    }

    const consumeResult = await atomicallyConsumeEmailVerificationOtp({
      email,
      type: OtpType.VERIFY_EMAIL,
      token,
    });
    if (consumeResult === -1) throw expiredOtpError();
    if (consumeResult !== 1) throw otpNotExistError();

    const sessionId = generateToken();
    const sessionKey = `session:${user.id}:${sessionId}`;

    const accessToken = generateJWT({
      payload: { id: user.id },
      secret: env.jwt.accessTokenSecret,
      options: { expiresIn: 60 * 15 },
    });

    const refreshToken = generateJWT({
      payload: { id: user.id, email: user.email, sessionId },
      secret: env.jwt.refreshTokenSecret,
      options: { expiresIn: "30d" },
    });

    await redisClient
      .multi()
      .hSet(sessionKey, {
        id: user.id,
        email: user.email,
        refreshToken,
        previousRefreshToken: "",
        rotateTokenAt: "",
      })
      .expire(sessionKey, 30 * 24 * 60 * 60)
      .exec();

    const updatedUser = await updateUserRecord(user.id, {
      emailVerifiedAt: new Date(),
    });

    return {
      data: {
        accessToken,
        refreshToken,
        userData: updatedUser,
      },
      success: true,
      message: "User verified successfully",
    };
  }

  async login({
    email,
    password,
  }: {
    email: string;
    password: string;
  }): Promise<ServiceResponseT<ILoginData>> {
    const user = await findUserByEmailWithSensitive(email);
    if (!user) {
      throw userNotExistsError();
    }

    if (!user.emailVerifiedAt) {
      throw userNotVerifiedError();
    }

    const isMatched = await compareHashed(password, user.password || "");
    if (!isMatched) throw invalidPasswordError();

    const sessionId = generateToken();
    const sessionKey = `session:${user.id}:${sessionId}`;

    const accessToken = generateJWT({
      payload: { id: user.id },
      secret: env.jwt.accessTokenSecret,
      options: { expiresIn: 60 * 15 },
    });

    const refreshToken = generateJWT({
      payload: { id: user.id, email: user.email, sessionId },
      secret: env.jwt.refreshTokenSecret,
      options: { expiresIn: "30d" },
    });

    await redisClient
      .multi()
      .hSet(sessionKey, {
        id: user.id,
        email: user.email,
        refreshToken,
        previousRefreshToken: "",
        rotateTokenAt: "",
      })
      .expire(sessionKey, 30 * 24 * 60 * 60)
      .exec();

    return {
      data: {
        accessToken,
        refreshToken,
        userData: UserDto.toSafeUser(user),
      },
      success: true,
      message: "User logged in successfully",
    };
  }

  async logout({
    refreshToken,
  }: {
    refreshToken: string;
  }): Promise<ServiceResponseT<null>> {
    if (!refreshToken) {
      throw unauthenticatedError();
    }

    let decoded;

    try {
      decoded = jwt.verify(refreshToken, env.jwt.refreshTokenSecret) as {
        id: number;
        email: string;
        sessionId: string;
      };
    } catch {
      throw unauthenticatedError();
    }

    if (!decoded)
      return {
        data: null,
        success: true,
        message: "User logged out successfully",
      };

    if (isNaN(decoded.id)) {
      throw userNotExistsError();
    }

    const session = (await redisClient.hGetAll(
      `session:${decoded.id}:${decoded.sessionId}`,
    )) as AuthSession;

    if (
      !session ||
      session.id !== String(decoded.id) ||
      session.email !== decoded.email ||
      session.refreshToken !== refreshToken
    ) {
      throw unauthenticatedError();
    }

    await redisClient.del(`session:${decoded.id}:${decoded.sessionId}`);

    return {
      data: null,
      success: true,
      message: "User logged out successfully",
    };
  }

  async forgotPassword({
    email,
  }: {
    email: string;
  }): Promise<ServiceResponseT<IForgotPasswordData>> {
    const user = await findUserByEmail(email);

    if (!user) {
      throw userNotExistsError();
    }

    if (!user.emailVerifiedAt) {
      throw userNotVerifiedError();
    }

    const { otp, result } = await refreshOrCreateOtp({
      email,
      type: OtpType.RESET_PASSWORD,
    });

    const emailSent = await this.emailService.sendOtpEmail(email, otp);

    return {
      data: {
        email: result.email,
        token: result.token,
      },
      success: true,
      message: emailSent
        ? `We sent OTP to ${result.email}`
        : "Demo OTP is ready for verification",
    };
  }

  async resendOtp({
    email,
    type,
  }: {
    email: string;
    type: OtpType;
  }): Promise<ServiceResponseT<IResendOtpData>> {
    const user = await findUserByEmail(email);

    if (!user) {
      throw userNotExistsError();
    }

    if (!user.emailVerifiedAt && type === OtpType.RESET_PASSWORD) {
      throw userNotVerifiedError();
    }

    const { otp, result } = await refreshOrCreateOtp({
      email,
      type,
    });

    const emailSent = await this.emailService.sendOtpEmail(email, otp);

    return {
      data: {
        email: result.email,
        token: result.token,
      },
      success: true,
      message: emailSent
        ? `We sent OTP to ${result.email}`
        : "Demo OTP is ready for verification",
    };
  }

  async verifyResetPasswordOtp({
    email,
    otp,
    token,
  }: {
    email: string;
    otp: string;
    token: string;
  }): Promise<ServiceResponseT<IVerifyResetOtpData>> {
    const user = await findUserByEmail(email);
    if (!user) {
      throw userNotExistsError();
    }

    if (!user.emailVerifiedAt) {
      throw userNotVerifiedError();
    }

    const otpRow = await getOtpByEmail({ email, type: OtpType.RESET_PASSWORD });
    if (!otpRow) {
      throw otpNotExistError();
    }

    if (isOtpExpired(otpRow.expiresAt)) {
      throw expiredOtpError();
    }

    const isTokenInvalid = token !== otpRow.token;
    if (isTokenInvalid) {
      throw invalidTokenError();
    }

    const isMatched = await isOtpMatched(otp, otpRow.otp);

    if (!isMatched) {
      if (await recordOtpFailure({ email, type: OtpType.RESET_PASSWORD })) {
        throw otpAttemptLimitExceededError();
      }
      throw unmatchedOtpError();
    }

    const verifyResult = await atomicallyVerifyOtp({
      email,
      type: OtpType.RESET_PASSWORD,
      token,
    });
    if (verifyResult === -1) throw expiredOtpError();
    if (verifyResult !== 1) throw otpNotExistError();

    return {
      data: {
        email: otpRow.email,
        token: otpRow.token,
      },
      success: true,
      message: "OTP is successfully verified.",
    };
  }

  async resetPassword({
    email,
    password,
    token,
  }: {
    email: string;
    password: string;
    token: string;
  }): Promise<ServiceResponseT<SafeUserT>> {
    const user = await findUserByEmail(email);
    if (!user) {
      throw userNotExistsError();
    }

    if (!user.emailVerifiedAt) {
      throw userNotVerifiedError();
    }

    const otpRow = await getOtpByEmail({ email, type: OtpType.RESET_PASSWORD });
    if (!otpRow) {
      throw otpNotExistError();
    }

    if (isOtpExpired(otpRow.expiresAt)) {
      throw expiredOtpError();
    }

    if (!otpRow.verifiedAt) {
      throw otpNotVerifiedError();
    }

    const isTokenInvalid = token !== otpRow.token;
    if (isTokenInvalid) {
      throw invalidTokenError();
    }

    const consumeResult = await atomicallyConsumeOtp({
      email,
      type: OtpType.RESET_PASSWORD,
      token,
    });
    if (consumeResult === -1) throw expiredOtpError();
    if (consumeResult !== 1) throw otpNotVerifiedError();

    const result = await updateUserRecord(user.id, {
      password: await hash(password),
    });

    return {
      data: result,
      success: true,
      message: "Successfully reset your account password.",
    };
  }

  async refreshTokens({
    refreshToken,
  }: {
    refreshToken: string;
  }): Promise<ServiceResponseT<IRefreshTokenData>> {
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, env.jwt.refreshTokenSecret) as {
        id: number;
        email: string;
        sessionId: string;
      };
    } catch (err: any) {
      if (err.name === "TokenExpiredError") {
        throw unauthenticatedError();
      } else {
        // Return a specific error or use the application's error handling for invalid tokens
        throw invalidRefreshTokenError();
      }
    }

    if (isNaN(decoded.id)) {
      throw userNotExistsError();
    }

    if (!decoded.sessionId) {
      throw invalidRefreshTokenError();
    }

    const sessionKey = `session:${decoded.id}:${decoded.sessionId}`;

    const user = (await redisClient.hGetAll(sessionKey)) as AuthSession;

    if (!user) {
      throw userNotExistsError();
    }

    if (user.email !== decoded.email) {
      throw unauthenticatedError();
    }

    // Token rotation logic
    const refreshTokenMatches = user.refreshToken === refreshToken;
    const previousRefreshTokenMatches =
      user.previousRefreshToken === refreshToken;
    const withinRotationGracePeriod =
      user.rotateTokenAt &&
      Date.now() <= new Date(user.rotateTokenAt).getTime() + 30 * 1000;

    if (
      (!refreshTokenMatches && !previousRefreshTokenMatches) ||
      (previousRefreshTokenMatches && !withinRotationGracePeriod)
    ) {
      throw retryAndLogoutError();
    }

    const newAccessToken = generateJWT({
      payload: { id: user.id },
      secret: env.jwt.accessTokenSecret,
      options: { expiresIn: 60 * 15 },
    });

    const newRefreshToken = generateJWT({
      payload: { id: user.id, email: user.email, sessionId: decoded.sessionId },
      secret: env.jwt.refreshTokenSecret,
      options: { expiresIn: "30d" },
    });

    await redisClient
      .multi()
      .hSet(sessionKey, {
        refreshToken: newRefreshToken,
        previousRefreshToken: refreshToken,
        rotateTokenAt: new Date().toISOString(),
      })
      .expire(sessionKey, 30 * 24 * 60 * 60)
      .exec();

    return {
      data: {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        userData: user as unknown as AuthSession,
      },
      success: true,
      message: "Tokens refreshed successfully.",
    };
  }

  async googleLogin(user: SafeUserT): Promise<ServiceResponseT<ILoginData>> {
    const sessionId = generateToken();
    const sessionKey = `session:${user.id}:${sessionId}`;
    const accessToken = generateJWT({
      payload: { id: user.id },
      secret: env.jwt.accessTokenSecret,
      options: { expiresIn: 60 * 15 },
    });

    const refreshToken = generateJWT({
      payload: { id: user.id, email: user.email, sessionId },
      secret: env.jwt.refreshTokenSecret,
      options: { expiresIn: "30d" },
    });

    await redisClient
      .multi()
      .hSet(sessionKey, {
        id: user.id,
        email: user.email,
        refreshToken,
        previousRefreshToken: "",
        rotateTokenAt: "",
      })
      .expire(sessionKey, 30 * 24 * 60 * 60)
      .exec();

    const updatedUser = await updateUserRecord(user.id, {
      provider: AuthProvider.GOOGLE,
    });

    return {
      data: {
        accessToken,
        refreshToken,
        userData: updatedUser,
      },
      success: true,
      message: "Successfully login with Google",
    };
  }

  async checkAuth(
    userId?: number | undefined,
  ): Promise<ServiceResponseT<SafeUserT | null>> {
    if (!userId) {
      return {
        success: false,
        data: null,
        message: "User ID not found.",
      };
    }

    const user = await findUserById(userId);

    if (!user) {
      return {
        data: null,
        success: false,
        message: "User not found.",
      };
    }

    return {
      success: true,
      data: user as SafeUserT,
      message: "User is authenticated.",
    };
  }
}
