-- Phase 19: the shared tabs of a board, each a saved label filter.
-- CreateTable
CREATE TABLE `BoardTab` (
    `id` CHAR(36) NOT NULL,
    `boardId` CHAR(36) NOT NULL,
    `spaceId` CHAR(36) NOT NULL,
    `labelId` CHAR(36) NOT NULL,
    `position` VARCHAR(64) NOT NULL,
    `seq` BIGINT NOT NULL,
    `deletedAt` DATETIME(3) NULL,

    INDEX `BoardTab_boardId_idx`(`boardId`),
    INDEX `BoardTab_labelId_idx`(`labelId`),
    INDEX `BoardTab_spaceId_seq_idx`(`spaceId`, `seq`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `BoardTab` ADD CONSTRAINT `BoardTab_boardId_fkey` FOREIGN KEY (`boardId`) REFERENCES `Board`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BoardTab` ADD CONSTRAINT `BoardTab_labelId_fkey` FOREIGN KEY (`labelId`) REFERENCES `Label`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
