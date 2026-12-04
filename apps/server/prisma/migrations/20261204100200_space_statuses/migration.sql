-- Phase 26: the default columns ("statuses") of a team or project space; new boards of the space start with them.
-- CreateTable
CREATE TABLE `SpaceStatus` (
    `id` CHAR(36) NOT NULL,
    `spaceId` CHAR(36) NOT NULL,
    `name` VARCHAR(80) NOT NULL,
    `kind` VARCHAR(8) NOT NULL DEFAULT 'custom',
    `color` VARCHAR(7) NULL,
    `labelId` CHAR(36) NULL,
    `wipLimit` INTEGER NULL,
    `position` VARCHAR(64) NOT NULL,
    `seq` BIGINT NOT NULL,
    `deletedAt` DATETIME(3) NULL,

    INDEX `SpaceStatus_spaceId_seq_idx`(`spaceId`, `seq`),
    INDEX `SpaceStatus_labelId_idx`(`labelId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SpaceStatus` ADD CONSTRAINT `SpaceStatus_spaceId_fkey` FOREIGN KEY (`spaceId`) REFERENCES `Space`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SpaceStatus` ADD CONSTRAINT `SpaceStatus_labelId_fkey` FOREIGN KEY (`labelId`) REFERENCES `Label`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
