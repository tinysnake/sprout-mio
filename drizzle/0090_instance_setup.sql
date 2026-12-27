CREATE TABLE `account_role` (
	`user_id` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "account_role_role_check" CHECK("account_role"."role" in ('admin', 'member')),
	CONSTRAINT "account_role_created_at_check" CHECK(typeof("account_role"."created_at") = 'integer')
);
--> statement-breakpoint
CREATE TABLE `admin_password_reset` (
	`admin_user_id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`admin_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "admin_password_reset_token_hash_check" CHECK(length("admin_password_reset"."token_hash") = 64),
	CONSTRAINT "admin_password_reset_time_check" CHECK(typeof("admin_password_reset"."expires_at") = 'integer' and "admin_password_reset"."expires_at" > "admin_password_reset"."created_at" and typeof("admin_password_reset"."created_at") = 'integer')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `admin_password_reset_token_hash_unique` ON `admin_password_reset` (`token_hash`);--> statement-breakpoint
CREATE TABLE `instance_setup` (
	`id` text PRIMARY KEY NOT NULL,
	`admin_user_id` text,
	`completed_at` integer,
	FOREIGN KEY (`admin_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "instance_setup_singleton_check" CHECK("instance_setup"."id" = 'singleton'),
	CONSTRAINT "instance_setup_selection_check" CHECK(("instance_setup"."admin_user_id" is null) = ("instance_setup"."completed_at" is null)),
	CONSTRAINT "instance_setup_completed_at_check" CHECK("instance_setup"."completed_at" is null or typeof("instance_setup"."completed_at") = 'integer')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `instance_setup_admin_user_unique` ON `instance_setup` (`admin_user_id`);
--> statement-breakpoint
INSERT INTO `account_role` (`user_id`, `role`, `created_at`)
SELECT `id`,
	CASE WHEN (SELECT count(*) FROM `user`) = 1 THEN 'admin' ELSE 'member' END,
	`created_at`
FROM `user`;
--> statement-breakpoint
INSERT INTO `instance_setup` (`id`, `admin_user_id`, `completed_at`)
SELECT 'singleton', `id`, `created_at`
FROM `user`
WHERE (SELECT count(*) FROM `user`) = 1
ORDER BY `created_at` ASC, `rowid` ASC
LIMIT 1;
--> statement-breakpoint
INSERT INTO `instance_setup` (`id`, `admin_user_id`, `completed_at`)
SELECT 'singleton', NULL, NULL
WHERE (SELECT count(*) FROM `user`) > 1;
--> statement-breakpoint
UPDATE `account`
SET `password` = NULL
WHERE `provider_id` = 'credential' AND (SELECT count(*) FROM `user`) > 1;
--> statement-breakpoint
DELETE FROM `session`
WHERE (SELECT count(*) FROM `user`) > 1;
