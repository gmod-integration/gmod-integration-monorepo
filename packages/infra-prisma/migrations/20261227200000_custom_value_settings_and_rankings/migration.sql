-- CreateTable
CREATE TABLE `gm_server_custom_value` (
    `serverID` CHAR(255) NOT NULL,
    `key` VARCHAR(64) NOT NULL,
    `label` VARCHAR(64) NULL,
    `emoji` VARCHAR(64) NULL,
    `format` VARCHAR(16) NOT NULL DEFAULT 'auto',
    `showInStats` BOOLEAN NOT NULL DEFAULT true,
    `leaderboard` BOOLEAN NOT NULL DEFAULT false,
    `isNumeric` BOOLEAN NOT NULL DEFAULT false,
    `lastSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`serverID`, `key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `gm_server_stat_custom_value` (
    `server_id` CHAR(255) NOT NULL,
    `steam_id` CHAR(30) NOT NULL,
    `key` VARCHAR(64) NOT NULL,
    `value` DOUBLE NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `gm_server_stat_custom_value_server_id_key_value_idx`(`server_id`, `key`, `value`),
    PRIMARY KEY (`server_id`, `steam_id`, `key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `gm_server_custom_value` ADD CONSTRAINT `gm_server_custom_value_serverID_fkey` FOREIGN KEY (`serverID`) REFERENCES `gm_server`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `gm_server_stat_custom_value` ADD CONSTRAINT `gm_server_stat_custom_value_server_id_steam_id_fkey` FOREIGN KEY (`server_id`, `steam_id`) REFERENCES `gm_server_stat`(`server_id`, `steam_id`) ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill from existing statistics so the dashboard and leaderboards start with what players already
-- reported. Only plain keys are read here: any other key is recorded at the player's next disconnect.
INSERT IGNORE INTO `gm_server_custom_value` (`serverID`, `key`, `isNumeric`, `lastSeenAt`, `updatedAt`)
SELECT s.`server_id`, k.`name`,
       MAX(JSON_UNQUOTE(JSON_EXTRACT(s.`doc`, CONCAT('$."', k.`name`, '"'))) REGEXP '^-?[0-9]+(\\.[0-9]+)?$'),
       MAX(s.`last_connect`), CURRENT_TIMESTAMP(3)
FROM (
    SELECT `server_id`, `last_connect`,
           CASE WHEN JSON_VALID(`custom_values`) THEN
               CASE WHEN JSON_TYPE(`custom_values`) = 'OBJECT' THEN `custom_values` END
           END AS `doc`
    FROM `gm_server_stat`
) s,
JSON_TABLE(JSON_KEYS(s.`doc`), '$[*]' COLUMNS (`name` VARCHAR(64) PATH '$')) k
WHERE k.`name` REGEXP '^[A-Za-z0-9_]{1,64}$'
GROUP BY s.`server_id`, k.`name`;

INSERT IGNORE INTO `gm_server_stat_custom_value` (`server_id`, `steam_id`, `key`, `value`, `updatedAt`)
SELECT v.`server_id`, v.`steam_id`, v.`name`, CAST(v.`text` AS DOUBLE), v.`last_connect`
FROM (
    SELECT s.`server_id`, s.`steam_id`, s.`last_connect`, k.`name`,
           JSON_UNQUOTE(JSON_EXTRACT(s.`doc`, CONCAT('$."', k.`name`, '"'))) AS `text`
    FROM (
        SELECT `server_id`, `steam_id`, `last_connect`,
               CASE WHEN JSON_VALID(`custom_values`) THEN
                   CASE WHEN JSON_TYPE(`custom_values`) = 'OBJECT' THEN `custom_values` END
               END AS `doc`
        FROM `gm_server_stat`
    ) s,
    JSON_TABLE(JSON_KEYS(s.`doc`), '$[*]' COLUMNS (`name` VARCHAR(64) PATH '$')) k
    WHERE k.`name` REGEXP '^[A-Za-z0-9_]{1,64}$'
) v
WHERE v.`text` REGEXP '^-?[0-9]+(\\.[0-9]+)?$';
