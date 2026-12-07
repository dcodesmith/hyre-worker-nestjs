import { createHash, createHmac, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ThrottlerException } from "@nestjs/throttler";
import {
  AccountVerificationStage,
  AccountVerificationStatus,
  ChauffeurApprovalStatus,
  DocumentStatus,
  DocumentType,
  FleetOwnerAccountType,
  type FleetOwnerAccountVerification,
  FleetOwnerStatus,
  NameMatchStatus,
  Prisma,
  ProviderVerificationStatus,
  VerificationDecisionStatus,
  VerificationInterventionKind,
  VerificationInterventionStatus,
} from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { toLogError } from "../../common/logging/error-logging.helper";
import type { EnvConfig } from "../../config/env.config";
import { normalizeDriversLicenseNumber } from "../../shared/drivers-license-number";
import { DatabaseService, isUniqueConstraintError } from "../database/database.service";
import { DriversLicenseLookupService } from "../drivers-license/drivers-license-lookup.service";
import { InterventionService } from "../intervention/intervention.service";
import type { MonoDriversLicenseResult, MonoNinResult } from "../mono/mono.interface";
import { MonoError } from "../mono/mono.service";
import { NinLookupService } from "../nin/nin-lookup.service";
import type { PremblyCacResult } from "../prembly/prembly.interface";
import { PremblyError, PremblyService } from "../prembly/prembly.service";
import { StorageService } from "../storage/storage.service";
import type { AccountDocuments } from "./account-documents.pipe";
import type {
  AccountIdentityVerificationDto,
  CreateAccountVerificationDto,
  DrivingCredentialsDto,
  PayoutVerificationDto,
  UploadedAccountDocument,
} from "./account-verification.dto";
import {
  AccountAlreadyVerifiedException,
  AccountDocumentInvalidException,
  AccountEmailNotVerifiedException,
  AccountManualReviewRejectedException,
  AccountPhoneNotVerifiedException,
  AccountVerificationChangedException,
  AccountVerificationErrorCode,
  AccountVerificationException,
  AccountVerificationNotFoundException,
  AccountVerificationOperationFailedException,
  AccountVerificationReviewNotFoundException,
  AccountVerificationReviewNotPendingException,
  AccountVerificationReviewPendingException,
  AccountVerificationStepIncompleteException,
  BankAccountNameMismatchException,
  BankAccountProviderUnavailableException,
  BankAccountUnresolvedException,
  BusinessInactiveException,
  BusinessNameMismatchException,
  BusinessOwnerDriverInvalidException,
  CacNotVerifiedException,
  NinNotVerifiedException,
  OwnerDriverLicenseExpiredException,
  OwnerDriverLicenseIdentityMismatchException,
  OwnerDriverLicenseNotApprovedException,
  OwnerDriverLicenseNotVerifiedException,
  OwnerDriverLicenseRequiredException,
} from "./account-verification.error";
import {
  BANK_ACCOUNT_LOOKUP,
  type BankAccountLookup,
  BankAccountLookupError,
} from "./bank-account-lookup.service";
import { InvalidSelfieImageError, SelfieImageService } from "./selfie-image.service";
import {
  ProviderVerificationException,
  VerificationErrorCode,
  VerificationIdempotencyKeyReusedException,
  VerificationRequestInProgressException,
} from "./verification.error";

const CORPORATE_SUFFIXES = new Set([
  "CO",
  "COMPANY",
  "INC",
  "INCORPORATED",
  "LIMITED",
  "LLC",
  "LTD",
  "PLC",
]);
const PERSON_TITLES = new Set(["DR", "MISS", "MR", "MRS", "MS"]);
const PROCESSING_TTL_MS = 15 * 60 * 1000;
const VERIFICATION_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_IDENTITY_ATTEMPTS_PER_DAY = 3;
const MAX_PAYOUT_ATTEMPTS_PER_DAY = 5;

type VerifiedAccountIdentity = {
  identity: MonoNinResult;
  legalName: string;
  business?: PremblyCacResult;
  businessNameMatch?: NameMatchStatus;
  representativeNameMatch?: NameMatchStatus;
};

type StageResponse = Prisma.InputJsonObject;
type OwnerDriverLicenseResult = MonoDriversLicenseResult | "OUTAGE" | null;

type IdentityStageClaim =
  | { kind: "CLAIMED"; verification: FleetOwnerAccountVerification }
  | { kind: "REPLAYED"; response: StageResponse };

type IdentityStageClaimArgs = {
  userId: string;
  idempotencyKey: string;
  requestHash: string;
  input: AccountIdentityVerificationDto;
  accountIsApproved: boolean;
  attempt?: number;
};

type OnboardingProgress = {
  identityComplete: boolean;
  payoutComplete: boolean;
  drivingComplete: boolean;
  submissionComplete: boolean;
};

function identityLookupReady(verification: FleetOwnerAccountVerification): boolean {
  if (verification.identityDateOfBirth) return true;
  if (verification.accountType === FleetOwnerAccountType.BUSINESS) return true;
  if (
    verification.submittedAt ||
    verification.status === AccountVerificationStatus.SUCCEEDED ||
    verification.status === AccountVerificationStatus.REVIEW_REQUIRED
  ) {
    return true;
  }
  return Boolean(verification.drivingCompletedAt) && verification.isOwnerDriver !== true;
}

function onboardingProgress(
  verification: FleetOwnerAccountVerification | null,
): OnboardingProgress {
  return {
    identityComplete: Boolean(
      (verification?.identityVerifiedAt ?? verification?.legalName) &&
        verification &&
        identityLookupReady(verification),
    ),
    payoutComplete: Boolean(verification?.payoutVerifiedAt ?? verification?.accountName),
    drivingComplete:
      verification?.accountType === FleetOwnerAccountType.BUSINESS ||
      (Boolean(verification?.drivingCompletedAt ?? verification?.submittedAt) &&
        (verification?.status !== AccountVerificationStatus.DRAFT ||
          verification.isOwnerDriver !== true ||
          Boolean(verification.driversLicenseHash))),
    submissionComplete:
      verification?.status === AccountVerificationStatus.SUCCEEDED ||
      verification?.status === AccountVerificationStatus.REVIEW_REQUIRED,
  };
}

function nextOnboardingAction({
  emailVerified,
  phoneVerified,
  progress,
  selfieRetakeRequired,
  verificationRejected,
  verificationStatus,
}: {
  emailVerified: boolean;
  phoneVerified: boolean;
  progress: OnboardingProgress;
  selfieRetakeRequired: boolean;
  verificationRejected: boolean;
  verificationStatus?: AccountVerificationStatus;
}) {
  if (!emailVerified) return "VERIFY_EMAIL";
  if (!phoneVerified) return "VERIFY_PHONE";
  if (verificationRejected) return "REJECTED";
  if (selfieRetakeRequired) return "RETAKE_SELFIE";
  if (!progress.identityComplete) return "VERIFY_IDENTITY";
  if (!progress.payoutComplete) return "VERIFY_PAYOUT";
  if (!progress.drivingComplete) return "PROVIDE_DRIVING_CREDENTIALS";
  if (!progress.submissionComplete) return "SUBMIT_ACCOUNT";
  return verificationStatus === AccountVerificationStatus.REVIEW_REQUIRED
    ? "WAIT_FOR_REVIEW"
    : "COMPLETE";
}

function reviewedStepStatus(complete: boolean, requiresReview: boolean) {
  if (!complete) return "PENDING";
  return requiresReview ? "REVIEW_REQUIRED" : "VERIFIED";
}

function drivingStepStatus(verification: FleetOwnerAccountVerification | null, complete: boolean) {
  if (verification?.accountType === FleetOwnerAccountType.BUSINESS) return "SKIPPED";
  return complete ? "COMPLETED" : "PENDING";
}

function submissionStepStatus(verification: FleetOwnerAccountVerification | null) {
  if (verification?.status === AccountVerificationStatus.SUCCEEDED) return "VERIFIED";
  if (verification?.status === AccountVerificationStatus.REVIEW_REQUIRED) {
    return "REVIEW_REQUIRED";
  }
  return "PENDING";
}

function drivingDocumentStatus(
  hasUpload: boolean,
  isOwnerDriver: boolean,
  existingDocumentApproved: boolean,
) {
  if (hasUpload) return "PENDING";
  return isOwnerDriver && existingDocumentApproved ? "APPROVED" : null;
}

function accountRequiredActions({
  emailVerified,
  phoneVerified,
  fleetOwnerStatus,
  verificationStatus,
  isOwnerDriver,
  driverLicenseStatus,
}: {
  emailVerified: boolean;
  phoneVerified: boolean;
  fleetOwnerStatus: FleetOwnerStatus;
  verificationStatus: AccountVerificationStatus | undefined;
  isOwnerDriver: boolean;
  driverLicenseStatus: DocumentStatus | undefined;
}): string[] {
  const requiredActions: string[] = [];
  if (!emailVerified) requiredActions.push("VERIFY_EMAIL");
  if (!phoneVerified) requiredActions.push("VERIFY_PHONE");
  if (
    (!verificationStatus && fleetOwnerStatus !== FleetOwnerStatus.APPROVED) ||
    verificationStatus === AccountVerificationStatus.FAILED ||
    verificationStatus === AccountVerificationStatus.DRAFT
  ) {
    requiredActions.push("VERIFY_ACCOUNT");
  }
  if (isOwnerDriver && (!driverLicenseStatus || driverLicenseStatus === DocumentStatus.REJECTED)) {
    requiredActions.push("UPLOAD_DRIVERS_LICENSE");
  }
  return requiredActions;
}

function accountOnboardingStatus({
  requiredActions,
  verificationStatus,
  hasOnboarded,
  fleetOwnerStatus,
}: {
  requiredActions: string[];
  verificationStatus: AccountVerificationStatus | undefined;
  hasOnboarded: boolean;
  fleetOwnerStatus: FleetOwnerStatus;
}) {
  if (requiredActions.length > 0) return "ACTION_REQUIRED";
  if (verificationStatus === AccountVerificationStatus.REVIEW_REQUIRED) return "UNDER_REVIEW";
  return hasOnboarded && fleetOwnerStatus === FleetOwnerStatus.APPROVED
    ? "VERIFIED"
    : "ACTION_REQUIRED";
}

@Injectable()
export class AccountVerificationService {
  private readonly hashKey: string;

  constructor(
    configService: ConfigService<EnvConfig, true>,
    private readonly databaseService: DatabaseService,
    private readonly ninLookupService: NinLookupService,
    private readonly premblyService: PremblyService,
    private readonly driversLicenseLookupService: DriversLicenseLookupService,
    @Inject(BANK_ACCOUNT_LOOKUP)
    private readonly bankAccountLookupService: BankAccountLookup,
    private readonly storageService: StorageService,
    private readonly interventionService: InterventionService,
    private readonly selfieImageService: SelfieImageService,
    private readonly logger: PinoLogger,
  ) {
    this.hashKey = configService.get("HMAC_KEY", { infer: true });
    this.logger.setContext(AccountVerificationService.name);
  }

  async create({
    userId,
    idempotencyKey,
    input,
    documents,
  }: {
    userId: string;
    idempotencyKey: string;
    input: CreateAccountVerificationDto;
    documents: AccountDocuments;
  }) {
    const user = await this.assertUserCanVerify(userId);
    if (input.accountType === FleetOwnerAccountType.BUSINESS && input.isOwnerDriver) {
      throw new BusinessOwnerDriverInvalidException();
    }
    await this.assertDocumentsValid(userId, input.isOwnerDriver, documents);

    const requestHash = this.hashRequest(input, documents);
    const claim = await this.claimVerification({
      userId,
      idempotencyKey,
      requestHash,
      input,
      accountIsApproved: user.fleetOwnerStatus === FleetOwnerStatus.APPROVED,
    });
    if (claim.kind === "REPLAYED") return claim.response;
    const verification = claim.verification;

    const uploaded: Array<{ type: DocumentType; key: string; url: string }> = [];
    let selfieUpload: { key: string; url: string } | null = null;
    try {
      const { identity, legalName, business, businessNameMatch, representativeNameMatch } =
        await this.verifyIdentity(input);
      const driversLicense = await this.verifyOwnerDriverLicense(input, identity);

      const resolvedAccount = await this.bankAccountLookupService.resolveBankAccount(
        input.bankName,
        input.bankCode,
        input.accountNumber,
      );
      const bankNameMatch = this.matchBankAccountName({
        accountType: input.accountType,
        identity,
        business,
        accountName: resolvedAccount.accountName,
      });
      if (bankNameMatch === NameMatchStatus.MISMATCHED) {
        throw new BankAccountNameMismatchException();
      }

      for (const [type, file] of [
        [DocumentType.DRIVERS_LICENSE, documents.driversLicense],
        [DocumentType.LASDRI, documents.lasdri],
      ] as const) {
        if (file) {
          uploaded.push(
            await this.uploadDocument({
              userId,
              verificationId: verification.id,
              type,
              file,
            }),
          );
        }
      }
      if (input.isOwnerDriver && documents.selfie) {
        selfieUpload = await this.uploadSelfie(userId, verification.id, documents.selfie);
      }

      const verifiedAt = new Date();
      const needsReview =
        input.isOwnerDriver ||
        driversLicense === "OUTAGE" ||
        bankNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
        businessNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
        representativeNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
        business?.status === null;
      const status = needsReview
        ? AccountVerificationStatus.REVIEW_REQUIRED
        : AccountVerificationStatus.SUCCEEDED;

      const previousDocuments = await this.databaseService.documentApproval.findMany({
        where: {
          userId,
          documentType: { in: uploaded.map(({ type }) => type) },
        },
        select: { documentType: true, documentUrl: true },
      });
      const result = await this.databaseService.$transaction(async (tx) => {
        const lease = await tx.fleetOwnerAccountVerification.updateMany({
          where: {
            id: verification.id,
            status: AccountVerificationStatus.PROCESSING,
            processingExpiresAt: { gt: verifiedAt },
          },
          data: { updatedAt: verifiedAt },
        });
        if (lease.count === 0) throw new AccountVerificationChangedException();

        await tx.bankDetails.upsert({
          where: { userId },
          create: {
            userId,
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumber: resolvedAccount.accountNumber,
            accountName: resolvedAccount.accountName,
            isVerified: status === AccountVerificationStatus.SUCCEEDED,
            lastVerifiedAt: verifiedAt,
          },
          update: {
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumber: resolvedAccount.accountNumber,
            accountName: resolvedAccount.accountName,
            isVerified: status === AccountVerificationStatus.SUCCEEDED,
            lastVerifiedAt: verifiedAt,
            verificationResponse: null,
          },
        });

        let driversLicenseDocumentId: string | null = null;
        for (const document of uploaded) {
          const approvedDocument = await tx.documentApproval.upsert({
            where: {
              documentType_userId: { documentType: document.type, userId },
            },
            create: {
              userId,
              documentType: document.type,
              documentUrl: document.url,
            },
            update: {
              documentUrl: document.url,
              status: DocumentStatus.PENDING,
              notes: null,
              approvedAt: null,
              approvedById: null,
            },
          });
          if (document.type === DocumentType.DRIVERS_LICENSE) {
            driversLicenseDocumentId = approvedDocument.id;
          }
        }

        await tx.user.update({
          where: { id: userId },
          data: {
            name: legalName,
            isOwnerDriver: input.isOwnerDriver,
            hasOnboarded: true,
            fleetOwnerStatus:
              status === AccountVerificationStatus.SUCCEEDED
                ? FleetOwnerStatus.APPROVED
                : FleetOwnerStatus.PROCESSING,
          },
        });

        const completed = await tx.fleetOwnerAccountVerification.update({
          where: { id: verification.id },
          data: {
            status,
            identityFirstName: identity.firstName,
            identityLastName: identity.lastName,
            identityDateOfBirth: identity.dateOfBirth,
            identityOfficialPhoto: input.isOwnerDriver ? identity.officialPhoto : null,
            legalName,
            businessName: business?.businessName,
            businessNameMatch,
            registrationNumber: business?.registrationNumber,
            registrationType: business?.registrationType,
            identityProviderRef: identity.reference,
            businessProviderRef: business?.reference,
            identityRequiresReview:
              businessNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
              representativeNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
              business?.status === null,
            identityVerifiedAt: verifiedAt,
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumberLast4: resolvedAccount.accountNumber.slice(-4),
            accountName: resolvedAccount.accountName,
            bankNameMatch,
            payoutVerifiedAt: verifiedAt,
            representativeNameMatch,
            ...this.driverLicenseData(driversLicense, input.driversLicenseNumber),
            selfieObjectKey: selfieUpload?.key,
            drivingCompletedAt: verifiedAt,
            submittedAt: verifiedAt,
          },
        });
        const interventionIds: string[] = [];
        if (driversLicense === "OUTAGE" && input.driversLicenseNumber) {
          const documentId = await this.resolveOwnerLicenseDocumentId(
            tx,
            userId,
            driversLicenseDocumentId,
          );
          const intervention = await this.interventionService.bindOwnerLicense(
            tx,
            completed.id,
            documentId,
            normalizeDriversLicenseNumber(input.driversLicenseNumber),
          );
          if (!intervention) throw new AccountVerificationChangedException();
          interventionIds.push(intervention.id);
        }
        if (input.isOwnerDriver) {
          const faceIntervention = await this.interventionService.bindOwnerFace(tx, completed.id);
          if (!faceIntervention) throw new AccountVerificationChangedException();
          interventionIds.push(faceIntervention.id);
        }
        return { completed, interventionIds };
      });

      await this.deleteReplacedDocuments(previousDocuments, uploaded);
      for (const interventionId of result.interventionIds) {
        await this.interventionService.dispatchIntervention(interventionId);
      }
      return this.toResponse(result.completed);
    } catch (error) {
      await this.deleteUploaded([...uploaded, ...(selfieUpload ? [selfieUpload] : [])]);
      throw await this.fail(verification.id, error);
    }
  }

  async verifyIdentityStage(
    userId: string,
    idempotencyKey: string,
    input: AccountIdentityVerificationDto,
  ) {
    const user = await this.assertUserCanVerify(userId);
    const requestHash = this.hashValue({ stage: "IDENTITY", input });
    const claim = await this.claimIdentityStage({
      userId,
      idempotencyKey,
      requestHash,
      input,
      accountIsApproved: user.fleetOwnerStatus === FleetOwnerStatus.APPROVED,
    });
    if (claim.kind === "REPLAYED") return claim.response;

    try {
      const verified = await this.verifyIdentity(input);
      const verifiedAt = new Date();
      const identityRequiresReview =
        verified.businessNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
        verified.representativeNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
        verified.business?.status === null;
      const completed = await this.databaseService.$transaction(async (tx) => {
        const lease = await tx.fleetOwnerAccountVerification.updateMany({
          where: {
            id: claim.verification.id,
            status: AccountVerificationStatus.PROCESSING,
            processingExpiresAt: { gt: verifiedAt },
          },
          data: { updatedAt: verifiedAt },
        });
        if (lease.count === 0) throw new AccountVerificationChangedException();

        await tx.bankDetails.updateMany({
          where: { userId },
          data: { isVerified: false },
        });
        return tx.fleetOwnerAccountVerification.update({
          where: { id: claim.verification.id },
          data: {
            status: AccountVerificationStatus.DRAFT,
            identityFirstName: verified.identity.firstName,
            identityLastName: verified.identity.lastName,
            identityDateOfBirth: verified.identity.dateOfBirth,
            identityOfficialPhoto:
              input.accountType === FleetOwnerAccountType.INDIVIDUAL
                ? verified.identity.officialPhoto
                : null,
            legalName: verified.legalName,
            businessName: verified.business?.businessName,
            businessNameMatch: verified.businessNameMatch,
            registrationNumber: verified.business?.registrationNumber,
            registrationType: verified.business?.registrationType,
            identityProviderRef: verified.identity.reference,
            businessProviderRef: verified.business?.reference,
            representativeNameMatch: verified.representativeNameMatch,
            identityRequiresReview,
            identityVerifiedAt: verifiedAt,
            isOwnerDriver: input.accountType === FleetOwnerAccountType.BUSINESS ? false : undefined,
            drivingCompletedAt:
              input.accountType === FleetOwnerAccountType.BUSINESS ? verifiedAt : undefined,
            processingExpiresAt: verifiedAt,
          },
        });
      });
      return this.toIdentityStageResponse(completed);
    } catch (error) {
      throw await this.fail(claim.verification.id, error);
    }
  }

  async verifyPayoutStage(userId: string, idempotencyKey: string, input: PayoutVerificationDto) {
    await this.assertUserCanVerify(userId);
    const requestHash = this.hashValue({ stage: AccountVerificationStage.PAYOUT, input });
    const replay = await this.findStageReplay({
      userId,
      idempotencyKey,
      stage: AccountVerificationStage.PAYOUT,
      requestHash,
    });
    if (replay) return replay;

    const verification = await this.findDraft(userId);
    if (!verification.identityVerifiedAt) {
      throw new AccountVerificationStepIncompleteException("IDENTITY");
    }
    await this.assertPayoutAttemptLimit(userId);
    const claim = await this.claimStageRequest({
      verificationId: verification.id,
      stage: AccountVerificationStage.PAYOUT,
      idempotencyKey,
      requestHash,
    });
    if (claim.kind === "REPLAYED") return claim.response;

    try {
      const resolvedAccount = await this.bankAccountLookupService.resolveBankAccount(
        input.bankName,
        input.bankCode,
        input.accountNumber,
      );
      const bankNameMatch = this.matchStoredBankAccountName(
        verification,
        resolvedAccount.accountName,
      );
      if (bankNameMatch === NameMatchStatus.MISMATCHED) {
        throw new BankAccountNameMismatchException();
      }

      const response: StageResponse = {
        status: bankNameMatch === NameMatchStatus.REVIEW_REQUIRED ? "REVIEW_REQUIRED" : "VERIFIED",
        bank: {
          bankName: input.bankName,
          accountName:
            bankNameMatch === NameMatchStatus.MATCHED ? resolvedAccount.accountName : null,
          accountNumber: this.maskLastFour(resolvedAccount.accountNumber),
          nameMatch: bankNameMatch,
        },
      };
      const verifiedAt = new Date();
      await this.databaseService.$transaction(async (tx) => {
        const lease = await tx.fleetOwnerAccountVerificationStageRequest.updateMany({
          where: {
            id: claim.requestId,
            status: ProviderVerificationStatus.PROCESSING,
            processingExpiresAt: { gt: verifiedAt },
          },
          data: { updatedAt: verifiedAt },
        });
        if (lease.count === 0) throw new AccountVerificationChangedException();

        const advanced = await tx.fleetOwnerAccountVerification.updateMany({
          where: { id: verification.id, status: AccountVerificationStatus.DRAFT },
          data: {
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumberLast4: resolvedAccount.accountNumber.slice(-4),
            accountName: resolvedAccount.accountName,
            bankNameMatch,
            payoutVerifiedAt: verifiedAt,
          },
        });
        if (advanced.count === 0) throw new AccountVerificationChangedException();

        await tx.bankDetails.upsert({
          where: { userId },
          create: {
            userId,
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumber: resolvedAccount.accountNumber,
            accountName: resolvedAccount.accountName,
            isVerified: false,
            lastVerifiedAt: verifiedAt,
          },
          update: {
            bankName: input.bankName,
            bankCode: resolvedAccount.bankCode,
            accountNumber: resolvedAccount.accountNumber,
            accountName: resolvedAccount.accountName,
            isVerified: false,
            lastVerifiedAt: verifiedAt,
            verificationResponse: null,
          },
        });
        await tx.fleetOwnerAccountVerificationStageRequest.update({
          where: { id: claim.requestId },
          data: { status: ProviderVerificationStatus.SUCCEEDED, response },
        });
      });
      return response;
    } catch (error) {
      throw await this.failStage(claim.requestId, error);
    }
  }

  async saveDrivingCredentialsStage({
    userId,
    idempotencyKey,
    input,
    documents,
  }: {
    userId: string;
    idempotencyKey: string;
    input: DrivingCredentialsDto;
    documents: AccountDocuments;
  }) {
    await this.assertUserCanVerify(userId);
    const requestHash = this.hashValue({
      stage: AccountVerificationStage.DRIVING,
      input,
      driversLicense: this.fileHash(documents.driversLicense),
      lasdri: this.fileHash(documents.lasdri),
      selfie: this.fileHash(documents.selfie),
    });
    const replay = await this.findStageReplay({
      userId,
      idempotencyKey,
      stage: AccountVerificationStage.DRIVING,
      requestHash,
    });
    if (replay) return replay;

    const verification = await this.findDraft(userId);
    const openLicenseIntervention = await this.databaseService.verificationIntervention.findFirst({
      where: {
        accountVerificationId: verification.id,
        kind: "OWNER_DRIVER_LICENSE",
        status: "OPEN",
      },
      select: { id: true },
    });
    if (openLicenseIntervention) throw new VerificationRequestInProgressException();
    if (!verification.payoutVerifiedAt) {
      throw new AccountVerificationStepIncompleteException("PAYOUT");
    }
    if (
      verification.accountType === FleetOwnerAccountType.BUSINESS &&
      (input.isOwnerDriver ||
        input.driversLicenseNumber ||
        documents.driversLicense ||
        documents.lasdri ||
        documents.selfie)
    ) {
      throw new BusinessOwnerDriverInvalidException();
    }
    const driverLicenseApproved = await this.assertDocumentsValid(
      userId,
      input.isOwnerDriver,
      documents,
    );
    const claim = await this.claimStageRequest({
      verificationId: verification.id,
      stage: AccountVerificationStage.DRIVING,
      idempotencyKey,
      requestHash,
    });
    if (claim.kind === "REPLAYED") return claim.response;

    const uploaded: Array<{ type: DocumentType; key: string; url: string }> = [];
    let selfieUpload: { key: string; url: string } | null = null;
    try {
      let driversLicense: OwnerDriverLicenseResult = null;
      if (input.isOwnerDriver) {
        if (!verification.identityFirstName || !verification.identityLastName) {
          throw new AccountVerificationOperationFailedException();
        }
        if (!verification.identityDateOfBirth) {
          throw new AccountVerificationStepIncompleteException("IDENTITY");
        }
        driversLicense = await this.verifyOwnerDriverLicense(input, {
          firstName: verification.identityFirstName,
          lastName: verification.identityLastName,
          dateOfBirth: verification.identityDateOfBirth,
        });
      }
      for (const [type, file] of [
        [DocumentType.DRIVERS_LICENSE, documents.driversLicense],
        [DocumentType.LASDRI, documents.lasdri],
      ] as const) {
        if (file) {
          uploaded.push(
            await this.uploadDocument({
              userId,
              verificationId: verification.id,
              type,
              file,
            }),
          );
        }
      }
      if (input.isOwnerDriver && documents.selfie) {
        selfieUpload = await this.uploadSelfie(userId, verification.id, documents.selfie);
      }
      const previousSelfieObjectKey = verification.selfieObjectKey;
      const previousDocuments = await this.databaseService.documentApproval.findMany({
        where: {
          userId,
          documentType: { in: uploaded.map(({ type }) => type) },
        },
        select: { documentType: true, documentUrl: true },
      });
      const response: StageResponse = {
        status: "COMPLETED",
        isOwnerDriver: input.isOwnerDriver,
        documents: {
          driversLicense: drivingDocumentStatus(
            Boolean(documents.driversLicense),
            input.isOwnerDriver,
            driverLicenseApproved,
          ),
          lasdri: documents.lasdri ? "PENDING" : null,
        },
      };
      const interventionIds = await this.databaseService.$transaction(async (tx) => {
        const completedAt = new Date();
        const lease = await tx.fleetOwnerAccountVerificationStageRequest.updateMany({
          where: {
            id: claim.requestId,
            status: ProviderVerificationStatus.PROCESSING,
            processingExpiresAt: { gt: completedAt },
          },
          data: { updatedAt: completedAt },
        });
        if (lease.count === 0) throw new AccountVerificationChangedException();

        const advanced = await tx.fleetOwnerAccountVerification.updateMany({
          where: { id: verification.id, status: AccountVerificationStatus.DRAFT },
          data: {
            isOwnerDriver: input.isOwnerDriver,
            ...this.driverLicenseData(driversLicense, input.driversLicenseNumber),
            selfieObjectKey: selfieUpload?.key ?? null,
            selfieRetakeRequired: false,
            faceDecision: VerificationDecisionStatus.PENDING,
            drivingCompletedAt: completedAt,
          },
        });
        if (advanced.count === 0) throw new AccountVerificationChangedException();

        let driversLicenseDocumentId: string | null = null;
        for (const document of uploaded) {
          const approvedDocument = await tx.documentApproval.upsert({
            where: {
              documentType_userId: { documentType: document.type, userId },
            },
            create: {
              userId,
              documentType: document.type,
              documentUrl: document.url,
            },
            update: {
              documentUrl: document.url,
              status: DocumentStatus.PENDING,
              notes: null,
              approvedAt: null,
              approvedById: null,
            },
          });
          if (document.type === DocumentType.DRIVERS_LICENSE) {
            driversLicenseDocumentId = approvedDocument.id;
          }
        }
        await tx.fleetOwnerAccountVerificationStageRequest.update({
          where: { id: claim.requestId },
          data: { status: ProviderVerificationStatus.SUCCEEDED, response },
        });
        const ids: string[] = [];
        if (driversLicense === "OUTAGE" && input.driversLicenseNumber) {
          const documentId = await this.resolveOwnerLicenseDocumentId(
            tx,
            userId,
            driversLicenseDocumentId,
          );
          const intervention = await this.interventionService.bindOwnerLicense(
            tx,
            verification.id,
            documentId,
            normalizeDriversLicenseNumber(input.driversLicenseNumber),
          );
          if (!intervention) throw new AccountVerificationChangedException();
          ids.push(intervention.id);
        }
        if (input.isOwnerDriver) {
          const faceIntervention = await this.interventionService.bindOwnerFace(
            tx,
            verification.id,
          );
          if (!faceIntervention) throw new AccountVerificationChangedException();
          ids.push(faceIntervention.id);
        }
        return ids;
      });
      await this.deleteReplacedDocuments(previousDocuments, uploaded);
      if (previousSelfieObjectKey && previousSelfieObjectKey !== selfieUpload?.key) {
        await this.deleteObjectWithRetry(previousSelfieObjectKey);
      }
      for (const interventionId of interventionIds) {
        await this.interventionService.dispatchIntervention(interventionId);
      }
      return response;
    } catch (error) {
      await this.deleteUploaded([...uploaded, ...(selfieUpload ? [selfieUpload] : [])]);
      throw await this.failStage(claim.requestId, error);
    }
  }

  async replaceSelfie(userId: string, idempotencyKey: string, selfie: UploadedAccountDocument) {
    await this.assertUserCanVerify(userId);
    const requestHash = this.hashValue({
      stage: AccountVerificationStage.DRIVING,
      selfieRetake: this.fileHash(selfie),
    });
    const replay = await this.findStageReplay({
      userId,
      idempotencyKey,
      stage: AccountVerificationStage.DRIVING,
      requestHash,
    });
    if (replay) return replay;
    const verification = await this.databaseService.fleetOwnerAccountVerification.findFirst({
      where: {
        userId,
        status: {
          in: [AccountVerificationStatus.DRAFT, AccountVerificationStatus.REVIEW_REQUIRED],
        },
        isOwnerDriver: true,
        selfieRetakeRequired: true,
      },
      orderBy: { createdAt: "desc" },
    });
    if (!verification) throw new AccountVerificationNotFoundException();
    const claim = await this.claimStageRequest({
      verificationId: verification.id,
      stage: AccountVerificationStage.DRIVING,
      idempotencyKey,
      requestHash,
    });
    if (claim.kind === "REPLAYED") return claim.response;

    let uploaded: { key: string; url: string } | null = null;
    try {
      uploaded = await this.uploadSelfie(userId, verification.id, selfie);
      const selfieObjectKey = uploaded.key;
      const response: StageResponse = { status: "COMPLETED", isOwnerDriver: true };
      const interventionId = await this.databaseService.$transaction(async (tx) => {
        const updated = await tx.fleetOwnerAccountVerification.updateMany({
          where: {
            id: verification.id,
            status: verification.status,
            selfieRetakeRequired: true,
            selfieObjectKey: null,
          },
          data: {
            selfieObjectKey,
            selfieRetakeRequired: false,
            faceDecision: VerificationDecisionStatus.PENDING,
          },
        });
        if (updated.count === 0) throw new AccountVerificationChangedException();
        const intervention = await this.interventionService.bindOwnerFace(tx, verification.id);
        if (!intervention) throw new AccountVerificationChangedException();
        await tx.fleetOwnerAccountVerificationStageRequest.update({
          where: { id: claim.requestId },
          data: { status: ProviderVerificationStatus.SUCCEEDED, response },
        });
        return intervention.id;
      });
      await this.interventionService.dispatchIntervention(interventionId);
      return response;
    } catch (error) {
      if (uploaded) await this.deleteUploaded([uploaded]);
      throw await this.failStage(claim.requestId, error);
    }
  }

  async submitStage(userId: string, idempotencyKey: string) {
    await this.assertUserCanVerify(userId);
    const requestHash = this.hashValue({ stage: AccountVerificationStage.SUBMISSION });
    const replay = await this.findStageReplay({
      userId,
      idempotencyKey,
      stage: AccountVerificationStage.SUBMISSION,
      requestHash,
    });
    if (replay) return replay;

    const verification = await this.findDraft(userId);
    if (!verification.identityVerifiedAt) {
      throw new AccountVerificationStepIncompleteException("IDENTITY");
    }
    if (!verification.payoutVerifiedAt) {
      throw new AccountVerificationStepIncompleteException("PAYOUT");
    }
    if (!verification.drivingCompletedAt || verification.isOwnerDriver === null) {
      throw new AccountVerificationStepIncompleteException("DRIVING");
    }
    const claim = await this.claimStageRequest({
      verificationId: verification.id,
      stage: AccountVerificationStage.SUBMISSION,
      idempotencyKey,
      requestHash,
    });
    if (claim.kind === "REPLAYED") return claim.response;

    try {
      return await this.databaseService.$transaction(async (tx) => {
        const submittedAt = new Date();
        const lease = await tx.fleetOwnerAccountVerificationStageRequest.updateMany({
          where: {
            id: claim.requestId,
            status: ProviderVerificationStatus.PROCESSING,
            processingExpiresAt: { gt: submittedAt },
          },
          data: { updatedAt: submittedAt },
        });
        if (lease.count === 0) throw new AccountVerificationChangedException();

        const advanced = await tx.fleetOwnerAccountVerification.updateMany({
          where: { id: verification.id, status: AccountVerificationStatus.DRAFT },
          data: { status: AccountVerificationStatus.PROCESSING },
        });
        if (advanced.count === 0) throw new AccountVerificationChangedException();

        const current = await tx.fleetOwnerAccountVerification.findUnique({
          where: { id: verification.id },
        });
        if (!current) throw new AccountVerificationNotFoundException();
        if (!current.identityVerifiedAt) throw new AccountVerificationChangedException();
        if (!current.payoutVerifiedAt) throw new AccountVerificationChangedException();
        if (!current.drivingCompletedAt || current.isOwnerDriver === null) {
          throw new AccountVerificationChangedException();
        }

        await this.ownerDriverApprovedOnSubmit(tx, userId, current);

        const needsReview =
          current.isOwnerDriver ||
          current.identityRequiresReview ||
          current.bankNameMatch === NameMatchStatus.REVIEW_REQUIRED ||
          (current.isOwnerDriver &&
            current.driversLicenseDecision === VerificationDecisionStatus.PENDING);
        const status = needsReview
          ? AccountVerificationStatus.REVIEW_REQUIRED
          : AccountVerificationStatus.SUCCEEDED;
        const bank = await tx.bankDetails.updateMany({
          where: { userId },
          data: { isVerified: status === AccountVerificationStatus.SUCCEEDED },
        });
        if (bank.count === 0) throw new AccountVerificationOperationFailedException();

        const userUpdated = await tx.user.updateMany({
          where: { id: userId, emailVerified: true, phoneVerifiedAt: { not: null } },
          data: {
            name: current.legalName,
            isOwnerDriver: current.isOwnerDriver,
            hasOnboarded: true,
            fleetOwnerStatus:
              status === AccountVerificationStatus.SUCCEEDED
                ? FleetOwnerStatus.APPROVED
                : FleetOwnerStatus.PROCESSING,
          },
        });
        if (userUpdated.count === 0) throw new AccountVerificationChangedException();
        const completed = await tx.fleetOwnerAccountVerification.update({
          where: { id: current.id },
          data: {
            status,
            submittedAt,
            identityOfficialPhoto: current.isOwnerDriver ? undefined : null,
          },
        });
        const response = this.toResponse(completed);
        await tx.fleetOwnerAccountVerificationStageRequest.update({
          where: { id: claim.requestId },
          data: {
            status: ProviderVerificationStatus.SUCCEEDED,
            response: response as Prisma.InputJsonObject,
          },
        });
        return response;
      });
    } catch (error) {
      throw await this.failStage(claim.requestId, error);
    }
  }

  async replaceRejectedDriversLicense(userId: string, file: UploadedAccountDocument) {
    const existing = await this.databaseService.documentApproval.findUnique({
      where: {
        documentType_userId: {
          documentType: DocumentType.DRIVERS_LICENSE,
          userId,
        },
      },
    });
    if (!existing || existing.status !== DocumentStatus.REJECTED) {
      throw new AccountDocumentInvalidException("Only a rejected driver's licence can be replaced");
    }

    const verification = await this.databaseService.fleetOwnerAccountVerification.findFirst({
      where: {
        userId,
        status: AccountVerificationStatus.REVIEW_REQUIRED,
        isOwnerDriver: true,
      },
      select: { id: true },
    });
    if (!verification) {
      throw new AccountVerificationReviewNotPendingException();
    }

    const uploaded = await this.uploadDocument({
      userId,
      verificationId: verification.id,
      type: DocumentType.DRIVERS_LICENSE,
      file,
    });
    let updated: Awaited<ReturnType<typeof this.databaseService.documentApproval.update>>;
    try {
      updated = await this.databaseService.$transaction((tx) =>
        tx.documentApproval.update({
          where: { id: existing.id, status: DocumentStatus.REJECTED },
          data: {
            documentUrl: uploaded.url,
            status: DocumentStatus.PENDING,
            notes: null,
            approvedAt: null,
            approvedById: null,
          },
        }),
      );
    } catch {
      await this.deleteUploaded([uploaded]);
      throw new AccountVerificationOperationFailedException();
    }

    await this.deleteObjectWithRetry(existing.documentUrl);
    return updated;
  }

  private async expireStaleVerification(userId: string) {
    await this.databaseService.fleetOwnerAccountVerification.updateMany({
      where: {
        userId,
        status: AccountVerificationStatus.PROCESSING,
        processingExpiresAt: { lte: new Date() },
      },
      data: {
        status: AccountVerificationStatus.FAILED,
        failureReason: AccountVerificationErrorCode.OPERATION_FAILED,
        identityOfficialPhoto: null,
      },
    });
  }

  private findVerificationByKey(userId: string, idempotencyKey: string) {
    return this.databaseService.fleetOwnerAccountVerification.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
    });
  }

  private findActiveVerification(userId: string) {
    return this.databaseService.fleetOwnerAccountVerification.findFirst({
      where: {
        userId,
        status: {
          in: [
            AccountVerificationStatus.DRAFT,
            AccountVerificationStatus.PROCESSING,
            AccountVerificationStatus.REVIEW_REQUIRED,
          ],
        },
      },
      select: { id: true, status: true },
    });
  }

  private async claimVerification({
    userId,
    idempotencyKey,
    requestHash,
    input,
    accountIsApproved,
  }: {
    userId: string;
    idempotencyKey: string;
    requestHash: string;
    input: CreateAccountVerificationDto;
    accountIsApproved: boolean;
  }) {
    await this.expireStaleVerification(userId);

    if (accountIsApproved) {
      const existing = await this.findVerificationByKey(userId, idempotencyKey);
      if (!existing) throw new AccountAlreadyVerifiedException();
      return { kind: "REPLAYED" as const, response: this.replay(existing, requestHash) };
    }

    const limitedReplay = await this.assertCreateAttemptLimits(userId, idempotencyKey);
    if (limitedReplay) {
      return { kind: "REPLAYED" as const, response: this.replay(limitedReplay, requestHash) };
    }

    try {
      const verification = await this.databaseService.fleetOwnerAccountVerification.create({
        data: {
          userId,
          idempotencyKey,
          requestHash,
          accountType: input.accountType,
          isOwnerDriver: input.isOwnerDriver,
          processingExpiresAt: new Date(Date.now() + PROCESSING_TTL_MS),
        },
      });
      return { kind: "CLAIMED" as const, verification };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const existing = await this.findVerificationByKey(userId, idempotencyKey);
      if (existing) {
        return { kind: "REPLAYED" as const, response: this.replay(existing, requestHash) };
      }
      const active = await this.findActiveVerification(userId);
      if (active?.status === AccountVerificationStatus.REVIEW_REQUIRED) {
        throw new AccountVerificationReviewPendingException();
      }
      if (active) throw new VerificationRequestInProgressException();
      throw error;
    }
  }

  private async claimIdentityStage({
    userId,
    idempotencyKey,
    requestHash,
    input,
    accountIsApproved,
    attempt = 1,
  }: IdentityStageClaimArgs): Promise<IdentityStageClaim> {
    await this.expireStaleVerification(userId);

    if (accountIsApproved) {
      const existing = await this.findVerificationByKey(userId, idempotencyKey);
      if (!existing) throw new AccountAlreadyVerifiedException();
      return {
        kind: "REPLAYED" as const,
        response: this.replayIdentityStage(existing, requestHash),
      };
    }

    if (attempt === 1) {
      const limitedReplay = await this.assertIdentityAttemptLimit(userId, idempotencyKey);
      if (limitedReplay) {
        return {
          kind: "REPLAYED" as const,
          response: this.replayIdentityStage(limitedReplay, requestHash),
        };
      }
    }

    try {
      const verification = await this.databaseService.fleetOwnerAccountVerification.create({
        data: {
          userId,
          idempotencyKey,
          requestHash,
          accountType: input.accountType,
          isOwnerDriver: input.accountType === FleetOwnerAccountType.BUSINESS ? false : undefined,
          processingExpiresAt: new Date(Date.now() + PROCESSING_TTL_MS),
        },
      });
      return { kind: "CLAIMED" as const, verification };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      return this.resolveIdentityStageConflict({
        userId,
        idempotencyKey,
        requestHash,
        input,
        accountIsApproved,
        attempt,
        originalError: error,
      });
    }
  }

  private async resolveIdentityStageConflict({
    userId,
    idempotencyKey,
    requestHash,
    input,
    accountIsApproved,
    attempt,
    originalError,
  }: IdentityStageClaimArgs & {
    attempt: number;
    originalError: unknown;
  }): Promise<IdentityStageClaim> {
    const existing = await this.findVerificationByKey(userId, idempotencyKey);
    if (existing) {
      return {
        kind: "REPLAYED",
        response: this.replayIdentityStage(existing, requestHash),
      };
    }

    const active = await this.findActiveVerification(userId);
    if (active?.status === AccountVerificationStatus.DRAFT && attempt === 1) {
      const superseded = await this.databaseService.fleetOwnerAccountVerification.updateMany({
        where: { id: active.id, status: AccountVerificationStatus.DRAFT },
        data: {
          status: AccountVerificationStatus.FAILED,
          failureReason: AccountVerificationErrorCode.OPERATION_FAILED,
          identityOfficialPhoto: null,
        },
      });
      if (superseded.count === 1) {
        return this.claimIdentityStage({
          userId,
          idempotencyKey,
          requestHash,
          input,
          accountIsApproved,
          attempt: attempt + 1,
        });
      }
    }
    if (active?.status === AccountVerificationStatus.REVIEW_REQUIRED) {
      throw new AccountVerificationReviewPendingException();
    }
    if (active) throw new VerificationRequestInProgressException();
    throw originalError;
  }

  private async assertIdentityAttemptLimit(
    userId: string,
    idempotencyKey: string,
  ): Promise<FleetOwnerAccountVerification | null> {
    const windowStart = new Date(Date.now() - VERIFICATION_ATTEMPT_WINDOW_MS);
    const identityAttempts = await this.databaseService.fleetOwnerAccountVerification.count({
      where: { userId, createdAt: { gte: windowStart } },
    });
    if (identityAttempts < MAX_IDENTITY_ATTEMPTS_PER_DAY) return null;

    const existing = await this.findVerificationByKey(userId, idempotencyKey);
    if (existing) return existing;
    throw new ThrottlerException();
  }

  private async assertCreateAttemptLimits(
    userId: string,
    idempotencyKey: string,
  ): Promise<FleetOwnerAccountVerification | null> {
    const windowStart = new Date(Date.now() - VERIFICATION_ATTEMPT_WINDOW_MS);
    const [identityAttempts, payoutAttempts] = await Promise.all([
      this.databaseService.fleetOwnerAccountVerification.count({
        where: { userId, createdAt: { gte: windowStart } },
      }),
      this.databaseService.fleetOwnerAccountVerificationStageRequest.count({
        where: {
          stage: AccountVerificationStage.PAYOUT,
          verification: { userId },
          createdAt: { gte: windowStart },
        },
      }),
    ]);
    if (
      identityAttempts < MAX_IDENTITY_ATTEMPTS_PER_DAY &&
      payoutAttempts < MAX_PAYOUT_ATTEMPTS_PER_DAY
    ) {
      return null;
    }

    const existing = await this.findVerificationByKey(userId, idempotencyKey);
    if (existing) return existing;
    throw new ThrottlerException();
  }

  private async assertPayoutAttemptLimit(userId: string): Promise<void> {
    const windowStart = new Date(Date.now() - VERIFICATION_ATTEMPT_WINDOW_MS);
    const payoutAttempts =
      await this.databaseService.fleetOwnerAccountVerificationStageRequest.count({
        where: {
          stage: AccountVerificationStage.PAYOUT,
          verification: { userId },
          createdAt: { gte: windowStart },
        },
      });
    if (payoutAttempts >= MAX_PAYOUT_ATTEMPTS_PER_DAY) {
      throw new ThrottlerException();
    }
  }

  private async findDraft(userId: string) {
    const verification = await this.databaseService.fleetOwnerAccountVerification.findFirst({
      where: { userId, status: AccountVerificationStatus.DRAFT },
      orderBy: { createdAt: "desc" },
    });
    if (!verification) throw new AccountVerificationNotFoundException();
    return verification;
  }

  private async findStageReplay({
    userId,
    idempotencyKey,
    stage,
    requestHash,
  }: {
    userId: string;
    idempotencyKey: string;
    stage: AccountVerificationStage;
    requestHash: string;
  }): Promise<StageResponse | undefined> {
    const verification = await this.databaseService.fleetOwnerAccountVerification.findFirst({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!verification) return undefined;

    const existing =
      await this.databaseService.fleetOwnerAccountVerificationStageRequest.findUnique({
        where: {
          verificationId_idempotencyKey: {
            verificationId: verification.id,
            idempotencyKey,
          },
        },
      });
    if (!existing) return undefined;
    if (existing.stage !== stage) throw new VerificationIdempotencyKeyReusedException();
    if (existing.requestHash !== requestHash) {
      throw new VerificationIdempotencyKeyReusedException();
    }
    const now = new Date();
    if (
      existing.status === ProviderVerificationStatus.PROCESSING &&
      existing.processingExpiresAt <= now
    ) {
      const expired =
        await this.databaseService.fleetOwnerAccountVerificationStageRequest.updateMany({
          where: {
            id: existing.id,
            status: ProviderVerificationStatus.PROCESSING,
            processingExpiresAt: { lte: now },
          },
          data: {
            status: ProviderVerificationStatus.FAILED,
            failureReason: AccountVerificationErrorCode.VERIFICATION_CHANGED,
          },
        });
      if (expired.count === 1) {
        throw new AccountVerificationChangedException();
      }
      const refreshed =
        await this.databaseService.fleetOwnerAccountVerificationStageRequest.findUnique({
          where: { id: existing.id },
        });
      if (!refreshed) return undefined;
      return this.replayStageRequest(refreshed, requestHash);
    }
    return this.replayStageRequest(existing, requestHash);
  }

  private async claimStageRequest({
    verificationId,
    stage,
    idempotencyKey,
    requestHash,
    attempt = 1,
  }: {
    verificationId: string;
    stage: AccountVerificationStage;
    idempotencyKey: string;
    requestHash: string;
    attempt?: number;
  }) {
    await this.databaseService.fleetOwnerAccountVerificationStageRequest.updateMany({
      where: {
        verificationId,
        stage,
        status: ProviderVerificationStatus.PROCESSING,
        processingExpiresAt: { lte: new Date() },
      },
      data: {
        status: ProviderVerificationStatus.FAILED,
        failureReason: AccountVerificationErrorCode.VERIFICATION_CHANGED,
      },
    });

    try {
      const request = await this.databaseService.fleetOwnerAccountVerificationStageRequest.create({
        data: {
          verificationId,
          stage,
          idempotencyKey,
          requestHash,
          processingExpiresAt: new Date(Date.now() + PROCESSING_TTL_MS),
        },
        select: { id: true },
      });
      return { kind: "CLAIMED" as const, requestId: request.id };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const existing =
        await this.databaseService.fleetOwnerAccountVerificationStageRequest.findUnique({
          where: { verificationId_idempotencyKey: { verificationId, idempotencyKey } },
        });
      if (!existing) {
        const active =
          await this.databaseService.fleetOwnerAccountVerificationStageRequest.findFirst({
            where: {
              verificationId,
              stage,
              status: ProviderVerificationStatus.PROCESSING,
            },
            select: { id: true },
          });
        if (active) throw new VerificationRequestInProgressException();
        if (attempt === 1) {
          return this.claimStageRequest({
            verificationId,
            stage,
            idempotencyKey,
            requestHash,
            attempt: attempt + 1,
          });
        }
        throw error;
      }
      return {
        kind: "REPLAYED" as const,
        response: this.replayStageRequest(existing, requestHash),
      };
    }
  }

  private replayStageRequest(
    request: {
      requestHash: string;
      status: ProviderVerificationStatus;
      failureReason: string | null;
      response: Prisma.JsonValue | null;
    },
    requestHash: string,
  ): StageResponse {
    if (request.requestHash !== requestHash) {
      throw new VerificationIdempotencyKeyReusedException();
    }
    if (request.status === ProviderVerificationStatus.PROCESSING) {
      throw new VerificationRequestInProgressException();
    }
    if (request.status === ProviderVerificationStatus.FAILED) {
      throw this.failureException(request.failureReason);
    }
    if (
      !request.response ||
      Array.isArray(request.response) ||
      typeof request.response !== "object"
    ) {
      throw new AccountVerificationOperationFailedException();
    }
    return request.response as StageResponse;
  }

  private async assertUserCanVerify(userId: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: {
        emailVerified: true,
        phoneVerifiedAt: true,
        fleetOwnerStatus: true,
      },
    });
    if (!user?.emailVerified) throw new AccountEmailNotVerifiedException();
    if (!user.phoneVerifiedAt) throw new AccountPhoneNotVerifiedException();
    return user;
  }

  private async assertDocumentsValid(
    userId: string,
    isOwnerDriver: boolean,
    documents: AccountDocuments,
  ): Promise<boolean> {
    if (!isOwnerDriver && (documents.driversLicense || documents.lasdri || documents.selfie)) {
      throw new AccountDocumentInvalidException(
        "Driver documents and selfies can only be uploaded for an owner-driver",
      );
    }
    if (!isOwnerDriver) return true;
    if (!documents.selfie) {
      throw new AccountDocumentInvalidException("A selfie is required for owner-drivers");
    }
    if (documents.driversLicense) return false;

    const existingDriverLicense = await this.databaseService.documentApproval.findUnique({
      where: {
        documentType_userId: { documentType: DocumentType.DRIVERS_LICENSE, userId },
      },
      select: { status: true },
    });
    if (!existingDriverLicense || existingDriverLicense.status === DocumentStatus.REJECTED) {
      throw new OwnerDriverLicenseRequiredException();
    }
    return existingDriverLicense.status === DocumentStatus.APPROVED;
  }

  private async resolveOwnerLicenseDocumentId(
    tx: Prisma.TransactionClient,
    userId: string,
    uploadedDocumentId: string | null,
  ): Promise<string> {
    if (uploadedDocumentId) return uploadedDocumentId;
    const existing = await tx.documentApproval.findUnique({
      where: {
        documentType_userId: { documentType: DocumentType.DRIVERS_LICENSE, userId },
      },
      select: { id: true, status: true },
    });
    if (!existing || existing.status === DocumentStatus.REJECTED) {
      throw new OwnerDriverLicenseRequiredException();
    }
    return existing.id;
  }

  private async ownerDriverApprovedOnSubmit(
    tx: Prisma.TransactionClient,
    userId: string,
    current: FleetOwnerAccountVerification,
  ): Promise<void> {
    if (!current.isOwnerDriver) return;

    const driverLicense = await tx.documentApproval.findUnique({
      where: {
        documentType_userId: {
          documentType: DocumentType.DRIVERS_LICENSE,
          userId,
        },
      },
      select: { status: true },
    });
    if (!driverLicense || driverLicense.status === DocumentStatus.REJECTED) {
      throw new OwnerDriverLicenseRequiredException();
    }
    if (!current.driversLicenseHash) {
      throw new OwnerDriverLicenseNotVerifiedException();
    }
    if (!current.selfieObjectKey) {
      throw new AccountVerificationStepIncompleteException("DRIVING");
    }
    if (current.faceDecision === VerificationDecisionStatus.REJECTED) {
      throw new AccountVerificationOperationFailedException();
    }
    if (current.faceDecision === VerificationDecisionStatus.PENDING) {
      const intervention = await tx.verificationIntervention.findFirst({
        where: {
          accountVerificationId: current.id,
          kind: VerificationInterventionKind.OWNER_DRIVER_FACE,
          status: VerificationInterventionStatus.OPEN,
        },
        select: { id: true },
      });
      if (!intervention) throw new AccountVerificationOperationFailedException();
    }
    if (current.driversLicenseDecision === VerificationDecisionStatus.REJECTED) {
      throw new OwnerDriverLicenseNotVerifiedException();
    }
    if (current.driversLicenseDecision === VerificationDecisionStatus.PENDING) {
      const intervention = await tx.verificationIntervention.findFirst({
        where: {
          accountVerificationId: current.id,
          kind: VerificationInterventionKind.OWNER_DRIVER_LICENSE,
          status: VerificationInterventionStatus.OPEN,
        },
        select: { id: true },
      });
      if (!intervention) throw new OwnerDriverLicenseNotVerifiedException();
      return;
    }
    if (
      current.driversLicenseExpiresAt &&
      current.driversLicenseExpiresAt < this.startOfTodayUtc()
    ) {
      throw new OwnerDriverLicenseExpiredException();
    }
  }

  private async verifyOwnerDriverLicense(
    input: Pick<DrivingCredentialsDto, "isOwnerDriver" | "driversLicenseNumber">,
    identity: Pick<MonoNinResult, "firstName" | "lastName" | "dateOfBirth">,
  ): Promise<OwnerDriverLicenseResult> {
    if (!input.isOwnerDriver) return null;
    if (!input.driversLicenseNumber) throw new OwnerDriverLicenseNotVerifiedException();
    const licenseNumber = normalizeDriversLicenseNumber(input.driversLicenseNumber);

    let license: MonoDriversLicenseResult;
    try {
      license = await this.driversLicenseLookupService.lookup(
        licenseNumber,
        identity.firstName,
        identity.lastName,
        identity.dateOfBirth,
      );
    } catch (error) {
      if (
        (error instanceof MonoError || error instanceof PremblyError) &&
        error.kind === "REJECTED"
      ) {
        throw new OwnerDriverLicenseNotVerifiedException();
      }
      if (
        (error instanceof MonoError || error instanceof PremblyError) &&
        ["UNAVAILABLE", "INVALID_RESPONSE"].includes(error.kind)
      ) {
        return "OUTAGE";
      }
      throw error;
    }

    if (
      this.normalizeName(identity.firstName) !== this.normalizeName(license.firstName) ||
      this.normalizeName(identity.lastName) !== this.normalizeName(license.lastName) ||
      identity.dateOfBirth.toISOString().slice(0, 10) !==
        license.dateOfBirth.toISOString().slice(0, 10)
    ) {
      throw new OwnerDriverLicenseIdentityMismatchException();
    }

    if (license.expiresAt < this.startOfTodayUtc()) throw new OwnerDriverLicenseExpiredException();
    return license;
  }

  private startOfTodayUtc(): Date {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    return today;
  }

  private driverLicenseData(
    license: OwnerDriverLicenseResult,
    licenseNumber = license && license !== "OUTAGE" ? license.licenseNumber : undefined,
  ) {
    const hashedNumber = licenseNumber ? normalizeDriversLicenseNumber(licenseNumber) : null;
    return {
      driversLicenseHash: hashedNumber
        ? createHmac("sha256", this.hashKey).update(hashedNumber).digest("hex")
        : null,
      driversLicenseLast4: hashedNumber?.slice(-4) ?? null,
      driversLicenseExpiresAt: license && license !== "OUTAGE" ? license.expiresAt : null,
      driversLicenseProviderRef: license && license !== "OUTAGE" ? license.reference : null,
      driversLicenseDecision:
        license && license !== "OUTAGE"
          ? VerificationDecisionStatus.APPROVED
          : VerificationDecisionStatus.PENDING,
    };
  }

  private async verifyIdentity(
    input: AccountIdentityVerificationDto,
  ): Promise<VerifiedAccountIdentity> {
    let identity: MonoNinResult;
    try {
      identity = await this.ninLookupService.lookup(input.nin);
    } catch (error) {
      if (
        (error instanceof MonoError || error instanceof PremblyError) &&
        error.kind === "REJECTED"
      ) {
        throw new NinNotVerifiedException();
      }
      throw error;
    }
    if (identity.dateOfBirth.toISOString().slice(0, 10) !== input.dateOfBirth) {
      throw new NinNotVerifiedException();
    }
    const legalName = this.fullName(identity);
    if (input.accountType === FleetOwnerAccountType.INDIVIDUAL) {
      return { identity, legalName };
    }

    let business: PremblyCacResult;
    try {
      business = await this.premblyService.verifyCac(
        input.registrationNumber,
        input.registrationType,
        input.businessName,
      );
    } catch (error) {
      if (error instanceof PremblyError && error.kind === "REJECTED") {
        throw new CacNotVerifiedException();
      }
      throw error;
    }
    if (business.status && business.status !== "ACTIVE") {
      throw new BusinessInactiveException();
    }
    const businessNameMatch = this.compareBusinessNames(input.businessName, business.businessName);
    if (businessNameMatch === NameMatchStatus.MISMATCHED) {
      throw new BusinessNameMismatchException();
    }
    return {
      identity,
      legalName,
      business,
      businessNameMatch,
      representativeNameMatch: this.matchRepresentative(identity, business.directors),
    };
  }

  private matchBankAccountName({
    accountType,
    identity,
    business,
    accountName,
  }: {
    accountType: FleetOwnerAccountType;
    identity: MonoNinResult;
    business: PremblyCacResult | undefined;
    accountName: string;
  }): NameMatchStatus {
    return accountType === FleetOwnerAccountType.BUSINESS && business
      ? this.compareBusinessNames(business.businessName, accountName)
      : this.comparePersonName(identity, accountName);
  }

  private matchStoredBankAccountName(
    verification: FleetOwnerAccountVerification,
    accountName: string,
  ): NameMatchStatus {
    if (verification.accountType === FleetOwnerAccountType.BUSINESS && verification.businessName) {
      return this.compareBusinessNames(verification.businessName, accountName);
    }
    if (!verification.identityFirstName || !verification.identityLastName) {
      throw new AccountVerificationOperationFailedException();
    }
    return this.comparePersonName(
      {
        firstName: verification.identityFirstName,
        lastName: verification.identityLastName,
      },
      accountName,
    );
  }

  async getStatus(userId: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: {
        emailVerified: true,
        phoneNumber: true,
        phoneVerifiedAt: true,
        hasOnboarded: true,
        isOwnerDriver: true,
        fleetOwnerStatus: true,
        bankDetails: {
          select: {
            bankName: true,
            accountName: true,
            accountNumber: true,
            isVerified: true,
          },
        },
        documents: {
          where: { documentType: { in: [DocumentType.DRIVERS_LICENSE, DocumentType.LASDRI] } },
          select: { documentType: true, status: true },
        },
        accountVerifications: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });
    if (!user) throw new AccountVerificationOperationFailedException();

    const verification = user.accountVerifications[0] ?? null;
    const driversLicense = user.documents.find(
      ({ documentType }) => documentType === DocumentType.DRIVERS_LICENSE,
    );
    const lasdri = user.documents.find(({ documentType }) => documentType === DocumentType.LASDRI);
    const progress = onboardingProgress(verification);
    const requiredActions = accountRequiredActions({
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerifiedAt !== null,
      fleetOwnerStatus: user.fleetOwnerStatus,
      verificationStatus: verification?.status,
      isOwnerDriver: user.isOwnerDriver,
      driverLicenseStatus: driversLicense?.status,
    });
    const status = accountOnboardingStatus({
      requiredActions,
      verificationStatus: verification?.status,
      hasOnboarded: user.hasOnboarded,
      fleetOwnerStatus: user.fleetOwnerStatus,
    });

    const identity =
      verification && progress.identityComplete
        ? {
            status: verification.identityRequiresReview
              ? AccountVerificationStatus.REVIEW_REQUIRED
              : AccountVerificationStatus.SUCCEEDED,
            legalName: verification.legalName,
            businessName: verification.businessName,
          }
        : null;
    const bank =
      user.bankDetails && progress.payoutComplete
        ? {
            bankName: user.bankDetails.bankName,
            accountName:
              user.bankDetails.isVerified || verification?.bankNameMatch === NameMatchStatus.MATCHED
                ? user.bankDetails.accountName
                : null,
            accountNumber: this.maskLastFour(user.bankDetails.accountNumber),
            verified: user.bankDetails.isVerified,
          }
        : null;

    return {
      status,
      accountType: verification?.accountType ?? null,
      isOwnerDriver: verification?.isOwnerDriver ?? user.isOwnerDriver,
      emailVerified: user.emailVerified,
      phone: {
        number: user.phoneNumber ? this.maskLastFour(user.phoneNumber) : null,
        verified: user.phoneVerifiedAt !== null,
      },
      identity,
      bank,
      documents: {
        driversLicense: driversLicense?.status ?? null,
        lasdri: lasdri?.status ?? null,
      },
      steps: {
        contact: user.emailVerified && user.phoneVerifiedAt ? "VERIFIED" : "PENDING",
        identity: reviewedStepStatus(
          progress.identityComplete,
          verification?.identityRequiresReview ?? false,
        ),
        payout: reviewedStepStatus(
          progress.payoutComplete,
          verification?.bankNameMatch === NameMatchStatus.REVIEW_REQUIRED,
        ),
        driving: drivingStepStatus(verification, progress.drivingComplete),
        submission: submissionStepStatus(verification),
      },
      nextAction: nextOnboardingAction({
        emailVerified: user.emailVerified,
        phoneVerified: user.phoneVerifiedAt !== null,
        progress,
        selfieRetakeRequired: verification?.selfieRetakeRequired ?? false,
        verificationRejected:
          verification?.failureReason === AccountVerificationErrorCode.MANUAL_REVIEW_REJECTED,
        verificationStatus: verification?.status,
      }),
      requiredActions,
    };
  }

  async approve(verificationId: string, reviewerId: string) {
    let promotedKey: string | null = null;
    let privateSelfieKey: string | null = null;
    try {
      const candidate = await this.databaseService.fleetOwnerAccountVerification.findUnique({
        where: { id: verificationId },
        select: {
          faceDecision: true,
          isOwnerDriver: true,
          selfieObjectKey: true,
          status: true,
          userId: true,
        },
      });
      const profile =
        candidate?.status === AccountVerificationStatus.REVIEW_REQUIRED &&
        candidate.isOwnerDriver &&
        candidate.faceDecision === VerificationDecisionStatus.APPROVED &&
        candidate.selfieObjectKey
          ? await this.storageService.promotePrivateImage(
              candidate.selfieObjectKey,
              `fleet-owners/${candidate.userId}/profile/${randomUUID()}.webp`,
            )
          : null;
      promotedKey = profile?.key ?? null;

      const response = await this.databaseService.$transaction(async (tx) => {
        const verification = await tx.fleetOwnerAccountVerification.findUnique({
          where: { id: verificationId },
          include: {
            user: {
              select: { emailVerified: true, phoneVerifiedAt: true },
            },
          },
        });
        if (!verification) throw new AccountVerificationReviewNotFoundException();
        if (verification.status !== AccountVerificationStatus.REVIEW_REQUIRED) {
          throw new AccountVerificationReviewNotPendingException();
        }
        if (!verification.user.emailVerified) throw new AccountEmailNotVerifiedException();
        if (!verification.user.phoneVerifiedAt) throw new AccountPhoneNotVerifiedException();

        let profileUrl: string | undefined;
        if (verification.isOwnerDriver) {
          const driversLicense = await tx.documentApproval.findUnique({
            where: {
              documentType_userId: {
                documentType: DocumentType.DRIVERS_LICENSE,
                userId: verification.userId,
              },
            },
            select: { status: true },
          });
          if (
            driversLicense?.status !== DocumentStatus.APPROVED ||
            verification.driversLicenseDecision !== VerificationDecisionStatus.APPROVED
          ) {
            throw new OwnerDriverLicenseNotApprovedException();
          }
          if (
            verification.faceDecision !== VerificationDecisionStatus.APPROVED ||
            !verification.selfieObjectKey ||
            verification.selfieObjectKey !== candidate?.selfieObjectKey ||
            !profile
          ) {
            throw new AccountVerificationReviewPendingException();
          }
          privateSelfieKey = verification.selfieObjectKey;
          profileUrl = profile.url;
        }

        const reviewedAt = new Date();
        const updated = await tx.fleetOwnerAccountVerification.updateMany({
          where: { id: verificationId, status: AccountVerificationStatus.REVIEW_REQUIRED },
          data: {
            status: AccountVerificationStatus.SUCCEEDED,
            reviewedById: reviewerId,
            reviewedAt,
            reviewNotes: null,
            selfieObjectKey: null,
            identityOfficialPhoto: null,
          },
        });
        if (updated.count === 0) throw new AccountVerificationReviewNotPendingException();

        const bank = await tx.bankDetails.updateMany({
          where: { userId: verification.userId },
          data: { isVerified: true, lastVerifiedAt: reviewedAt },
        });
        if (bank.count === 0) throw new AccountVerificationOperationFailedException();

        await tx.user.update({
          where: { id: verification.userId },
          data: {
            hasOnboarded: true,
            fleetOwnerStatus: FleetOwnerStatus.APPROVED,
            ...(verification.isOwnerDriver
              ? {
                  image: profileUrl,
                  chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
                }
              : {}),
          },
        });
        const completed = await tx.fleetOwnerAccountVerification.findUnique({
          where: { id: verificationId },
        });
        if (!completed) throw new AccountVerificationReviewNotFoundException();
        return this.toResponse(completed);
      });
      if (privateSelfieKey) await this.deleteObjectWithRetry(privateSelfieKey);
      return response;
    } catch (error) {
      if (promotedKey) await this.deleteObjectWithRetry(promotedKey);
      throw error;
    }
  }

  async reject(verificationId: string, reviewerId: string, notes: string) {
    const result = await this.databaseService.$transaction(async (tx) => {
      const verification = await tx.fleetOwnerAccountVerification.findUnique({
        where: { id: verificationId },
        select: { userId: true, status: true, selfieObjectKey: true },
      });
      if (!verification) throw new AccountVerificationReviewNotFoundException();
      if (verification.status !== AccountVerificationStatus.REVIEW_REQUIRED) {
        throw new AccountVerificationReviewNotPendingException();
      }

      const rejected = await tx.fleetOwnerAccountVerification.updateMany({
        where: { id: verificationId, status: AccountVerificationStatus.REVIEW_REQUIRED },
        data: {
          status: AccountVerificationStatus.FAILED,
          failureReason: AccountVerificationErrorCode.MANUAL_REVIEW_REJECTED,
          reviewedById: reviewerId,
          reviewedAt: new Date(),
          reviewNotes: notes,
          selfieObjectKey: null,
          identityOfficialPhoto: null,
        },
      });
      if (rejected.count === 0) throw new AccountVerificationReviewNotPendingException();

      await tx.bankDetails.updateMany({
        where: { userId: verification.userId },
        data: { isVerified: false },
      });
      await tx.user.update({
        where: { id: verification.userId },
        data: {
          hasOnboarded: false,
          fleetOwnerStatus: FleetOwnerStatus.ON_HOLD,
        },
      });
      await tx.verificationIntervention.updateMany({
        where: {
          accountVerificationId: verificationId,
          status: VerificationInterventionStatus.OPEN,
        },
        data: {
          status: VerificationInterventionStatus.REJECTED,
          encryptedPayload: null,
          resolvedAt: new Date(),
          resolutionSource: "ACCOUNT_REJECTED",
          resolutionNotes: notes,
        },
      });
      return { response: { success: true }, selfieObjectKey: verification.selfieObjectKey };
    });
    if (result.selfieObjectKey) await this.deleteObjectWithRetry(result.selfieObjectKey);
    return result.response;
  }

  private replay(verification: FleetOwnerAccountVerification, requestHash: string) {
    if (verification.requestHash !== requestHash) {
      throw new VerificationIdempotencyKeyReusedException();
    }
    if (verification.status === AccountVerificationStatus.PROCESSING) {
      throw new VerificationRequestInProgressException();
    }
    if (verification.status === AccountVerificationStatus.FAILED) {
      throw this.failureException(verification.failureReason);
    }
    return this.toResponse(verification);
  }

  private comparePersonName(
    person: Pick<MonoNinResult, "firstName" | "lastName">,
    candidateName: string,
  ): NameMatchStatus {
    const candidate = new Set(this.nameTokens(candidateName, PERSON_TITLES));
    const firstMatches = candidate.has(this.normalizeToken(person.firstName));
    const lastMatches = candidate.has(this.normalizeToken(person.lastName));
    if (firstMatches && lastMatches) return NameMatchStatus.MATCHED;
    if (firstMatches || lastMatches) return NameMatchStatus.REVIEW_REQUIRED;
    return NameMatchStatus.MISMATCHED;
  }

  private compareBusinessNames(expected: string, candidate: string): NameMatchStatus {
    const expectedTokens = this.nameTokens(expected, CORPORATE_SUFFIXES);
    const candidateTokens = this.nameTokens(candidate, CORPORATE_SUFFIXES);
    if (expectedTokens.length === 0 || candidateTokens.length === 0) {
      return NameMatchStatus.MISMATCHED;
    }
    const expectedSet = new Set(expectedTokens);
    const candidateSet = new Set(candidateTokens);
    if (
      expectedSet.size === candidateSet.size &&
      [...expectedSet].every((token) => candidateSet.has(token))
    ) {
      return NameMatchStatus.MATCHED;
    }
    const overlap = [...expectedSet].filter((token) => candidateSet.has(token)).length;
    return overlap / Math.max(expectedSet.size, candidateSet.size) >= 0.6
      ? NameMatchStatus.REVIEW_REQUIRED
      : NameMatchStatus.MISMATCHED;
  }

  private matchRepresentative(
    identity: MonoNinResult,
    directors: Array<{ firstName: string; lastName: string }>,
  ): NameMatchStatus {
    if (directors.length === 0) return NameMatchStatus.REVIEW_REQUIRED;
    const matches = new Set(
      directors.map((director) =>
        this.comparePersonName(identity, `${director.firstName} ${director.lastName}`),
      ),
    );
    return matches.has(NameMatchStatus.MATCHED)
      ? NameMatchStatus.MATCHED
      : NameMatchStatus.REVIEW_REQUIRED;
  }

  private nameTokens(value: string, ignored: Set<string>): string[] {
    return value
      .normalize("NFKD")
      .replaceAll(/\p{M}/gu, "")
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .map((token) => this.normalizeToken(token))
      .filter((token) => token && !ignored.has(token));
  }

  private normalizeToken(value: string): string {
    return value.normalize("NFKD").replaceAll(/\p{M}/gu, "").trim().toUpperCase();
  }

  private normalizeName(value: string): string {
    return this.normalizeToken(value).replaceAll(/[^A-Z0-9]/g, "");
  }

  private fullName(identity: MonoNinResult): string {
    return [identity.firstName, identity.middleName, identity.lastName].filter(Boolean).join(" ");
  }

  private hashRequest(input: CreateAccountVerificationDto, documents: AccountDocuments): string {
    return this.hashValue({
      ...input,
      driversLicense: this.fileHash(documents.driversLicense),
      lasdri: this.fileHash(documents.lasdri),
      selfie: this.fileHash(documents.selfie),
    });
  }

  private hashValue(value: unknown): string {
    return createHmac("sha256", this.hashKey).update(JSON.stringify(value)).digest("hex");
  }

  private fileHash(file?: UploadedAccountDocument): string | null {
    return file ? createHash("sha256").update(file.buffer).digest("hex") : null;
  }

  private async uploadDocument({
    userId,
    verificationId,
    type,
    file,
  }: {
    userId: string;
    verificationId: string;
    type: DocumentType;
    file: UploadedAccountDocument;
  }) {
    const extension = file.mimetype.startsWith("image/") ? "webp" : "pdf";
    const key = `fleet-owners/${userId}/account-verifications/${verificationId}/documents/${randomUUID()}.${extension}`;
    return {
      type,
      ...(await this.storageService.uploadBuffer(file.buffer, key, file.mimetype)),
    };
  }

  private async uploadSelfie(
    userId: string,
    verificationId: string,
    file: UploadedAccountDocument,
  ) {
    let processed: Buffer;
    try {
      processed = await this.selfieImageService.process(file);
    } catch (error) {
      if (error instanceof InvalidSelfieImageError) {
        throw new AccountDocumentInvalidException("The selfie image could not be processed");
      }
      throw error;
    }
    const key = `fleet-owners/${userId}/account-verifications/${verificationId}/documents/selfie-${randomUUID()}.webp`;
    return this.storageService.uploadBuffer(processed, key, "image/jpeg");
  }

  private async deleteUploaded(uploaded: Array<{ key: string }>): Promise<void> {
    await Promise.all(uploaded.map(({ key }) => this.deleteObjectWithRetry(key)));
  }

  private async deleteReplacedDocuments(
    previous: Array<{ documentType: DocumentType; documentUrl: string }>,
    replacements: Array<{ url: string }> = [],
  ): Promise<void> {
    const replacementUrls = new Set(replacements.map(({ url }) => url));
    await this.deleteUploaded(
      previous
        .filter(({ documentUrl }) => !replacementUrls.has(documentUrl))
        .map(({ documentUrl }) => ({ key: documentUrl })),
    );
  }

  private async deleteObjectWithRetry(key: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.storageService.deleteObjectByKey(key);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    this.logger.warn(
      { err: toLogError(lastError) },
      "Failed to delete an unreferenced account document after retries",
    );
  }

  private async fail(id: string, error: unknown): Promise<AccountVerificationException> {
    const exception = this.toException(error);
    await this.databaseService.fleetOwnerAccountVerification
      .updateMany({
        where: { id, status: AccountVerificationStatus.PROCESSING },
        data: {
          status: AccountVerificationStatus.FAILED,
          failureReason: exception.getErrorCode(),
          identityOfficialPhoto: null,
        },
      })
      .catch(() => undefined);
    return exception;
  }

  private async failStage(
    requestId: string,
    error: unknown,
  ): Promise<AccountVerificationException> {
    const exception = this.toException(error);
    await this.databaseService.fleetOwnerAccountVerificationStageRequest
      .updateMany({
        where: { id: requestId, status: ProviderVerificationStatus.PROCESSING },
        data: {
          status: ProviderVerificationStatus.FAILED,
          failureReason: exception.getErrorCode(),
        },
      })
      .catch(() => undefined);
    return exception;
  }

  private replayIdentityStage(
    verification: FleetOwnerAccountVerification,
    requestHash: string,
  ): StageResponse {
    if (verification.requestHash !== requestHash) {
      throw new VerificationIdempotencyKeyReusedException();
    }
    if (verification.status === AccountVerificationStatus.PROCESSING) {
      throw new VerificationRequestInProgressException();
    }
    if (verification.status === AccountVerificationStatus.FAILED) {
      throw this.failureException(verification.failureReason);
    }
    if (!verification.identityVerifiedAt) {
      throw new AccountVerificationOperationFailedException();
    }
    return this.toIdentityStageResponse(verification);
  }

  private toException(error: unknown): AccountVerificationException {
    if (error instanceof AccountVerificationException) return error;
    if (error instanceof PremblyError || error instanceof MonoError) {
      return new ProviderVerificationException(error.kind);
    }
    if (error instanceof BankAccountLookupError) {
      return error.kind === "REJECTED"
        ? new BankAccountUnresolvedException()
        : new BankAccountProviderUnavailableException();
    }
    this.logger.error(
      { err: toLogError(error) },
      "Unexpected fleet-owner account verification failure",
    );
    return new AccountVerificationOperationFailedException();
  }

  private failureException(reason: string | null): AccountVerificationException {
    switch (reason) {
      case AccountVerificationErrorCode.NIN_NOT_VERIFIED:
        return new NinNotVerifiedException();
      case AccountVerificationErrorCode.CAC_NOT_VERIFIED:
        return new CacNotVerifiedException();
      case VerificationErrorCode.PROVIDER_REJECTED:
        return new ProviderVerificationException("REJECTED");
      case VerificationErrorCode.PROVIDER_INVALID_RESPONSE:
        return new ProviderVerificationException("INVALID_RESPONSE");
      case VerificationErrorCode.PROVIDER_UNAVAILABLE:
        return new ProviderVerificationException("UNAVAILABLE");
      case AccountVerificationErrorCode.BANK_ACCOUNT_UNRESOLVED:
        return new BankAccountUnresolvedException();
      case AccountVerificationErrorCode.BANK_PROVIDER_UNAVAILABLE:
        return new BankAccountProviderUnavailableException();
      case AccountVerificationErrorCode.BANK_ACCOUNT_NAME_MISMATCH:
        return new BankAccountNameMismatchException();
      case AccountVerificationErrorCode.BUSINESS_INACTIVE:
        return new BusinessInactiveException();
      case AccountVerificationErrorCode.BUSINESS_NAME_MISMATCH:
        return new BusinessNameMismatchException();
      case AccountVerificationErrorCode.VERIFICATION_CHANGED:
        return new AccountVerificationChangedException();
      case AccountVerificationErrorCode.VERIFICATION_NOT_FOUND:
        return new AccountVerificationNotFoundException();
      case AccountVerificationErrorCode.DRIVER_LICENSE_REQUIRED:
        return new OwnerDriverLicenseRequiredException();
      case AccountVerificationErrorCode.DRIVER_LICENSE_NOT_VERIFIED:
        return new OwnerDriverLicenseNotVerifiedException();
      case AccountVerificationErrorCode.DRIVER_LICENSE_EXPIRED:
        return new OwnerDriverLicenseExpiredException();
      case AccountVerificationErrorCode.DRIVER_LICENSE_IDENTITY_MISMATCH:
        return new OwnerDriverLicenseIdentityMismatchException();
      case AccountVerificationErrorCode.MANUAL_REVIEW_REJECTED:
        return new AccountManualReviewRejectedException();
      default:
        return new AccountVerificationOperationFailedException();
    }
  }

  private toResponse(verification: FleetOwnerAccountVerification) {
    const exposeAccountName =
      verification.status === AccountVerificationStatus.SUCCEEDED ||
      verification.bankNameMatch === NameMatchStatus.MATCHED;
    return {
      id: verification.id,
      status: verification.status,
      accountType: verification.accountType,
      isOwnerDriver: verification.isOwnerDriver,
      legalName: verification.legalName,
      businessName: verification.businessName,
      bank: verification.accountName
        ? {
            bankName: verification.bankName,
            accountName: exposeAccountName ? verification.accountName : null,
            accountNumber: verification.accountNumberLast4
              ? `******${verification.accountNumberLast4}`
              : null,
            nameMatch: verification.bankNameMatch,
          }
        : null,
    };
  }

  private toIdentityStageResponse(verification: FleetOwnerAccountVerification): StageResponse {
    return {
      id: verification.id,
      status: verification.identityRequiresReview ? "REVIEW_REQUIRED" : "VERIFIED",
      accountType: verification.accountType,
      legalName: verification.legalName,
      businessName: verification.businessName,
    };
  }

  private maskLastFour(value: string): string {
    return `${"*".repeat(Math.max(0, value.length - 4))}${value.slice(-4)}`;
  }
}
