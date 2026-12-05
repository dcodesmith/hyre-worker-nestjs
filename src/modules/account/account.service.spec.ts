import { Test, type TestingModule } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { ADMIN, FLEET_OWNER, STAFF, USER } from "../auth/auth.const";
import { DatabaseService } from "../database/database.service";
import {
  AccountDeleteFailedException,
  AccountDeletionForbiddenException,
  AccountUserNotFoundException,
} from "./account.error";
import { AccountService } from "./account.service";

describe("AccountService", () => {
  let service: AccountService;
  let databaseService: {
    user: {
      findUnique: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    booking: {
      updateMany: ReturnType<typeof vi.fn>;
    };
    $transaction: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    databaseService = {
      user: {
        findUnique: vi.fn(),
        delete: vi.fn(),
      },
      booking: {
        updateMany: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccountService,
        {
          provide: DatabaseService,
          useValue: databaseService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<AccountService>(AccountService);
  });

  it("throws not found when user does not exist", async () => {
    databaseService.user.findUnique.mockResolvedValue(null);

    await expect(service.deleteUserAccount("missing-user")).rejects.toThrow(
      AccountUserNotFoundException,
    );
  });

  it.each([
    ["customer", [USER]],
    ["fleet owner", [FLEET_OWNER]],
  ])("anonymizes bookings and deletes a %s account", async (_label, roles) => {
    databaseService.user.findUnique.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      staffRevokedAt: null,
      roles: roles.map((name) => ({ name })),
    });
    databaseService.$transaction.mockResolvedValue([{ count: 2 }, {}]);

    const result = await service.deleteUserAccount("user-1");

    expect(databaseService.booking.updateMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      data: { userId: null, guestUser: null },
    });
    expect(databaseService.user.delete).toHaveBeenCalledWith({ where: { id: "user-1" } });
    expect(result).toEqual({ success: true });
  });

  it.each([
    ["admin", [ADMIN], null],
    ["staff", [STAFF], null],
    ["revoked staff", [USER], new Date("2026-03-01T00:00:00.000Z")],
  ])("forbids self-deletion for %s accounts", async (_label, roles, staffRevokedAt) => {
    databaseService.user.findUnique.mockResolvedValue({
      id: "privileged-1",
      email: "privileged@example.com",
      staffRevokedAt,
      roles: roles.map((name) => ({ name })),
    });

    await expect(service.deleteUserAccount("privileged-1")).rejects.toThrow(
      AccountDeletionForbiddenException,
    );
    expect(databaseService.$transaction).not.toHaveBeenCalled();
    expect(databaseService.user.delete).not.toHaveBeenCalled();
  });

  it("throws account deletion failed when transaction throws unexpected error", async () => {
    databaseService.user.findUnique.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      staffRevokedAt: null,
      roles: [{ name: USER }],
    });
    databaseService.$transaction.mockRejectedValue(new Error("db failure"));

    await expect(service.deleteUserAccount("user-1")).rejects.toThrow(AccountDeleteFailedException);
  });
});
