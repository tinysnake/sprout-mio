CREATE TABLE `project_extension` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`message` text NOT NULL,
	`output` text NOT NULL,
	`started_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_extension_status_check" CHECK("project_extension"."status" IN ('installing', 'installed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_extension_project_source_unique` ON `project_extension` (`project_id`,`source`);--> statement-breakpoint
CREATE INDEX `project_extension_project_status_idx` ON `project_extension` (`project_id`,`status`);