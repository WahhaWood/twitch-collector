ALTER TABLE "twitch_accounts" ADD COLUMN "farm_badges" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing accounts already farmed badges through auto_watch; keep that behaviour after splitting the switch.
UPDATE "twitch_accounts" SET "farm_badges" = "auto_watch";--> statement-breakpoint
CREATE INDEX "campaigns_kind_ends_at" ON "campaigns" USING btree ("kind","ends_at");--> statement-breakpoint
CREATE INDEX "progress_campaign_id" ON "progress" USING btree ("campaign_id");