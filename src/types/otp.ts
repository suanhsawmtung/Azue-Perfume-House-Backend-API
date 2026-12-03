export enum OtpType {
  VERIFY_EMAIL = "VERIFY_EMAIL",
  RESET_PASSWORD = "RESET_PASSWORD",
}

export interface OtpRecord {
  email: string;
  otp: string;
  token: string;
  type: OtpType;
  verifiedAt: string | null;
  expiresAt: string;
  createdAt: string;
  attempts: string;
}
