ALTER TABLE `submission_files` ADD `added_at` integer;--> statement-breakpoint
ALTER TABLE `submissions` ADD `add_files_until` integer;--> statement-breakpoint
ALTER TABLE `submissions` ADD `add_token` text;--> statement-breakpoint
ALTER TABLE `submissions` ADD `add_started_at` integer;