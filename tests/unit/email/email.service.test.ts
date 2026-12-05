import { env } from "../../../src/config/env";
import { createEmailProvider } from "../../../src/services/email/email.factory";
import { EmailService } from "../../../src/services/email/email.service";

jest.mock("../../../src/services/email/email.factory", () => ({
  createEmailProvider: jest.fn(),
}));

const mockedCreateEmailProvider = createEmailProvider as jest.MockedFunction<
  typeof createEmailProvider
>;

describe("EmailService OTP delivery", () => {
  const originalDemoMode = env.demoMode;

  afterEach(() => {
    env.demoMode = originalDemoMode;
    jest.clearAllMocks();
  });

  it("returns false instead of failing when demo mode email delivery is unavailable", async () => {
    env.demoMode = true;
    mockedCreateEmailProvider.mockReturnValue({
      sendEmail: jest.fn().mockRejectedValue(new Error("Resend unavailable")),
    });

    await expect(new EmailService().sendOtpEmail("demo@example.com", "654321"))
      .resolves.toBe(false);
  });

  it("preserves provider errors when demo mode is disabled", async () => {
    env.demoMode = false;
    const error = new Error("Resend unavailable");
    mockedCreateEmailProvider.mockReturnValue({
      sendEmail: jest.fn().mockRejectedValue(error),
    });

    await expect(new EmailService().sendOtpEmail("user@example.com", "654321"))
      .rejects.toBe(error);
  });
});
