-- Phase 26: a board column can be linked to a label (a card is in the column exactly while it wears the label).
-- AlterTable
ALTER TABLE `BoardColumn` ADD COLUMN `labelId` CHAR(36) NULL;

-- CreateIndex
CREATE INDEX `BoardColumn_labelId_idx` ON `BoardColumn`(`labelId`);

-- AddForeignKey
ALTER TABLE `BoardColumn` ADD CONSTRAINT `BoardColumn_labelId_fkey` FOREIGN KEY (`labelId`) REFERENCES `Label`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
