CREATE TABLE "wanted_rewards" (
	"account_id" integer NOT NULL,
	"campaign_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wanted_rewards_account_id_campaign_id_pk" PRIMARY KEY("account_id","campaign_id")
);
--> statement-breakpoint
ALTER TABLE "twitch_accounts" ADD COLUMN "farm_selected" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "wanted_rewards" ADD CONSTRAINT "wanted_rewards_account_id_twitch_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."twitch_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wanted_rewards" ADD CONSTRAINT "wanted_rewards_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;