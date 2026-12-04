-- Phase 22: two-step sign-in (factors, recovery codes, challenges), the sign-in methods of a session, and the team policy.
-- AlterTable
ALTER TABLE `RefreshToken` ADD COLUMN `amr` JSON NULL;

-- AlterTable
ALTER TABLE `Team` ADD COLUMN `mfaRequired` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `User` ADD COLUMN `mfaEnabledAt` DATETIME(3) NULL,
    ADD COLUMN `mfaFailures` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `mfaLockedUntil` DATETIME(3) NULL,
    ADD COLUMN `mfaStrongAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `MfaFactor` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `kind` VARCHAR(10) NOT NULL,
    `name` VARCHAR(60) NOT NULL,
    `secretEnc` VARCHAR(255) NULL,
    `keyId` VARCHAR(16) NULL,
    `lastStep` BIGINT NULL,
    `confirmed` BOOLEAN NOT NULL DEFAULT true,
    `credentialId` VARCHAR(512) NULL,
    `publicKey` TEXT NULL,
    `counter` BIGINT NULL,
    `transports` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NULL,

    UNIQUE INDEX `MfaFactor_credentialId_key`(`credentialId`),
    INDEX `MfaFactor_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RecoveryCode` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `codeHash` CHAR(64) NOT NULL,
    `usedAt` DATETIME(3) NULL,

    INDEX `RecoveryCode_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MfaChallenge` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `tokenHash` CHAR(64) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `emailCodeHash` CHAR(64) NULL,
    `emailSentAt` DATETIME(3) NULL,
    `webauthnChallenge` VARCHAR(255) NULL,
    `usedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `MfaChallenge_tokenHash_key`(`tokenHash`),
    INDEX `MfaChallenge_userId_idx`(`userId`),
    INDEX `MfaChallenge_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `MfaFactor` ADD CONSTRAINT `MfaFactor_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RecoveryCode` ADD CONSTRAINT `RecoveryCode_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MfaChallenge` ADD CONSTRAINT `MfaChallenge_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

