-- Phase 19: sub-labels. A child stores only its value ("01"), lives in its parent's space and is shown as "parent:value".
ALTER TABLE `Label` ADD COLUMN `parentId` CHAR(36) NULL;

-- CreateIndex
CREATE INDEX `Label_parentId_idx` ON `Label`(`parentId`);

-- AddForeignKey
ALTER TABLE `Label` ADD CONSTRAINT `Label_parentId_fkey` FOREIGN KEY (`parentId`) REFERENCES `Label`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
